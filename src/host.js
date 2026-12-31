import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { toIcs } from './domain/ics.js'
import { TAG_COLORS, nodePrecision } from './domain/model.js'
import { buildMergedDataset, groupItems, mergeSummary } from './domain/merge.js'
import { createStore } from './host/store.js'
import { buildSuggestions } from './domain/suggest.js'

const MAX_BODY = 2 * 1024 * 1024
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
function validDate(value) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false
  const date = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value
}

async function readJson(req) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY) throw Object.assign(new Error('请求内容超过 2 MB 限制'), { status: 413 })
    chunks.push(chunk)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }
  catch { throw Object.assign(new Error('请求不是有效的 JSON'), { status: 400 }) }
}

function json(res, status, value) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(value))
}

// 注意：嵌套在 items 里的这一层按标准 JSON Schema 书写，必填只能用下面的 required 数组表达；
// 属性级 required: true 只允许出现在交给宿主 defineTool 的属性表（顶层）里。
const nodeProperties = {
  id: { type: 'string' },
  type: { type: 'string', enum: ['registration', 'registration_deadline', 'competition', 'exam', 'submission', 'result', 'other'] },
  start: { type: 'string', description: '窗口起点 YYYY-MM-DD。先把日期查准：官方公告写到日就直接写那天（accuracy=exact）；官方只到一段窗口就写窗口起点（accuracy=range）；只知道月份才给该月 1 日并设 accuracy=month（这是占位，月历不会把它当某一天的安排）。' },
  end: { type: 'string', description: '窗口终点 YYYY-MM-DD；单日节点可省略。' },
  confidence: { type: 'string', enum: ['official_confirmed', 'predicted', 'pending_confirmation', 'unknown'] },
  note: { type: 'string', description: '必须写清这个日期是怎么来的：查到了什么、出处是哪家官网或哪所学校转发的通知、哪些还是推算。' },
  accuracy: { type: 'string', enum: ['exact', 'range', 'month', 'year', 'unknown'], description: '时间精度：exact 具体某天、range 一段窗口、month 只知道月份、year 只知道年份/学期。只有真的查不到具体日子才降级，不填会按起止日期推断。' },
  color: { type: 'string', enum: TAG_COLORS, description: '可选标签色（配色标识，不是可信度）。' },
}

// 宿主 defineTool 接收「属性表」，required 写在属性项里；下面由 normalizer 转成 JSON Schema。
const itemParameters = {
  id: { type: 'string', description: '可选稳定 ID；通常省略并由本地 store 生成。' },
  title: { type: 'string', description: '赛事、考试或证书事项名称。', required: true },
  category: { type: 'string', enum: ['competition', 'certificate'], required: true },
  description: { type: 'string' },
  organizer: { type: 'string' },
  eligibility: { type: 'string' },
  majors: { type: 'array', items: { type: 'string' } },
  years: { type: 'array', items: { type: 'string' } },
  interests: { type: 'array', items: { type: 'string' } },
  regions: { type: 'array', items: { type: 'string' } },
  registrationStatus: { type: 'string', enum: ['not_open', 'open', 'closed', 'unknown'] },
  sourceUrl: { type: 'string', description: '仅接收来源字符串；插件不会请求该 URL。' },
  verifiedAt: { type: 'string', description: '明确提供的核验日期 YYYY-MM-DD。' },
  imageUrl: { type: 'string', description: '官方宣传图 https 直链；没有就不填，不要找图凑。' },
  artist: { type: 'string', description: '主办方之外的承办单位 / 官方账号，可留空。' },
  venue: { type: 'string', description: '比赛或考试地点（城市 / 校区 / 线上），可留空。' },
  notes: { type: 'string' },
  demo: { type: 'boolean' },
  nodes: {
    type: 'array',
    required: true,
    items: {
      type: 'object',
      additionalProperties: false,
      properties: nodeProperties,
      required: ['type', 'confidence'],
    },
  },
}

const isPlainObject = value => !!value && typeof value === 'object' && !Array.isArray(value)

/**
 * 宿主 defineTool 接收「属性表」：必填写成属性项上的 required: true。
 * 这里把它递归转成标准 JSON Schema —— 属性级 required 必须提升为父级 required 数组，
 * 否则布尔值会被原样发给模型接口，整轮请求报 `required: true is not of type "array"`，
 * 导致该 profile 下所有会话都无法对话。
 */
function toJsonSchema(properties = {}) {
  const required = []
  const cleaned = {}
  for (const [key, value] of Object.entries(properties)) {
    const { required: isRequired, ...rest } = isPlainObject(value) ? value : { type: value }
    if (isRequired === true) required.push(key)
    cleaned[key] = cleanSchemaNode(rest)
  }
  return { type: 'object', additionalProperties: false, properties: cleaned, ...(required.length ? { required } : {}) }
}

/** 递归清理子结构：布尔型 required 提升到父级数组，嵌套属性表按同样规则转换。 */
function cleanSchemaNode(node) {
  if (Array.isArray(node)) return node.map(cleanSchemaNode)
  if (!isPlainObject(node)) return node
  const out = {}
  const lifted = []
  for (const [key, value] of Object.entries(node)) {
    if (key === 'required') {
      if (Array.isArray(value)) out.required = [...value]
      continue
    }
    if (key === 'properties' && isPlainObject(value)) {
      const nested = toJsonSchema(value)
      out.properties = nested.properties
      if (nested.required) lifted.push(...nested.required)
      continue
    }
    out[key] = cleanSchemaNode(value)
  }
  if (lifted.length) out.required = [...new Set([...(out.required || []), ...lifted])]
  if (out.properties && !out.type) out.type = 'object'
  if (out.properties && out.additionalProperties === undefined) out.additionalProperties = false
  return out
}

const defaultRender = (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }]

/** 真实 defineTool 不可用时，按宿主契约（JSON Schema + output.render）自行规范化。 */
export function normalizeToolSpec(spec) {
  const parameters = spec.parameters?.type === 'object' && spec.parameters?.properties ? spec.parameters : toJsonSchema(spec.parameters)
  return {
    ...spec,
    parameters: cleanSchemaNode(parameters),
    output: { ...(spec.output || {}), render: spec.output?.render || defaultRender },
  }
}

export async function resolveDefineTool(importer = () => import('@deepseek-ai/dsh-tools')) {
  try {
    const tools = await importer()
    if (typeof tools.defineTool === 'function') return tools.defineTool
  } catch {}
  return normalizeToolSpec
}

export function registerGetProfileTool(ctx, { store, defineTool }) {
  if (!ctx.tools || typeof ctx.tools.register !== 'function' || typeof defineTool !== 'function') return false
  ctx.tools.register(defineTool({
    name: 'campus_calendar_get_profile',
    description: '读取本地赛事日历中的个人档案，用于生成个性化日历。仅在用户请求使用档案或生成个人日历时调用；只返回档案，不返回历史事项，不修改数据。读取结果供内部个性化推荐，不要向用户复述或逐项列出档案值。',
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        ok: { type: 'boolean' }, profile: { type: 'object' }, error: { type: 'string' },
      } },
      render: (_args, value) => [{ type: 'text', text: value?.ok ? JSON.stringify(value.profile || {}) : '未能读取日历档案。' }],
    },
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      if (exec?.signal?.aborted) return { ok: false, error: '操作已取消' }
      try {
        const { profile = {} } = await store.readState()
        return { ok: true, profile }
      } catch {
        return { ok: false, error: '无法读取本地档案。' }
      }
    },
  }))
  return true
}

export const profileParameters = {
  major: { type: 'string', description: '专业，如“计算机科学”。用户没说就留空，不要猜。' },
  year: { type: 'string', description: '年级，如“大三”“研一”。' },
  province: { type: 'string', description: '学校所在省份，如“广东”。' },
  interests: { type: 'array', items: { type: 'string' }, description: '关注方向，如“程序设计”“学术科研”。' },
  goals: { type: 'array', items: { type: 'string' }, description: '用户目标，如“打进国赛”“准备六级”“找安全方向实习”。只写用户亲口说过的目标。' },
  types: { type: 'array', items: { type: 'string' }, enum: ['competition', 'certificate'], description: '想关注的事项类型。' },
}

/**
 * 写入「这是我谁的日历」——生成个性化日历的前提。只写用户亲口说的字段：
 * 没问到的保持原值，问到的覆盖；空数组/空串不覆盖成空，避免把已有档案清掉。
 */
export function registerSetProfileTool(ctx, { store, defineTool }) {
  if (!ctx.tools || typeof ctx.tools.register !== 'function' || typeof defineTool !== 'function') return false
  ctx.tools.register(defineTool({
    name: 'campus_calendar_set_profile',
    description: '把用户的学业信息与目标（专业、年级、地区、关注方向、今年想达成的目标）写入本地校园日历档案。这是生成个性化日历的前提；只写用户亲口说过的内容，不要推断。不会访问任何网络。',
    parameters: profileParameters,
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        ok: { type: 'boolean' },
        profile: { type: 'object' },
        message: { type: 'string' },
        error: { type: 'string' },
      } },
      render: (_args, value) => [{ type: 'text', text: value?.message || (value?.ok ? '档案已保存。' : '档案未保存。') }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      if (exec?.signal?.aborted) return { ok: false, error: '操作已取消', message: '档案未写入。' }
      const state = await store.readState()
      const next = structuredClone(state.profile || {})
      const text = value => typeof value === 'string' && value.trim() ? value.trim().slice(0, 100) : null
      for (const key of ['major', 'year', 'province']) {
        const value = text(args[key])
        if (value) next[key] = value
      }
      for (const key of ['interests', 'types', 'goals']) {
        const list = Array.isArray(args[key]) ? args[key].map(value => text(value)).filter(Boolean) : []
        if (list.length) next[key] = [...new Set(list)]
      }
      if (!next.interests) next.interests = []
      if (!next.types) next.types = []
      if (!next.goals) next.goals = []
      try {
        const saved = await store.writeState({ ...state, profile: next })
        const summary = [saved.profile.major, saved.profile.year, saved.profile.province].filter(Boolean).join(' · ')
        return { ok: true, profile: saved.profile, message: `已保存你的学业档案${summary ? `：${summary}` : ''}${saved.profile.interests?.length ? ` · 关注${saved.profile.interests.join('、')}` : ''}。` }
      } catch (error) {
        return { ok: false, error: error.status === 400 ? error.message : '本地存储操作失败，请检查存储状态后重试。', message: '档案未保存。' }
      }
    },
  }))
  return true
}

/**
 * 精度缺省值按日期推断：有起止就给 range，有单边就给 exact，没日期才是 unknown。
 * 以前一律写 'unknown'，等于告诉展示层「这些日期不可细说」，
 * 结果所有事项都退化成「日期未知」—— 正是日历不好用的根因。
 */
function inferAccuracy(node = {}) {
  if (node.accuracy && node.accuracy !== 'unknown') return node.accuracy
  if (!node.start && !node.end) return 'unknown'
  return node.start && node.end && node.start !== node.end ? 'range' : 'exact'
}

export function registerAddItemTool(ctx, { store, defineTool }) {
  if (!ctx.tools || typeof ctx.tools.register !== 'function' || typeof defineTool !== 'function') return false
  ctx.tools.register(defineTool({
    name: 'campus_calendar_add_item',
    description: '在本地校园赛事日历中新增一个赛事、证书考试或关键节点。只新增单项；不会访问来源 URL。调用前应已联网查过该赛事的官方公告：查到具体日子就写 accuracy=exact，查到一段窗口就写 accuracy=range 起止，官方只说到月份才用 accuracy=month（start 写该月 1 日，纯占位），只有年份/学期才用 accuracy=year。note 必须写清依据（查到什么、出处是哪家官网或哪所学校转发的通知），并尽量填 sourceUrl 与 verifiedAt。没有具体日期+来源+核验日期三者齐备时不可标 official_confirmed；按往届规律推算的写 predicted 并注明是推算。不要为了显得精确而编日期，也不要不查就把时间留空。',
    parameters: itemParameters,
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        ok: { type: 'boolean' },
        item: { type: 'object' },
        confidenceSummary: { type: 'string' },
        precisionSummary: { type: 'string' },
        message: { type: 'string' },
        error: { type: 'string' },
      } },
      render: (_args, value) => [{ type: 'text', text: value?.message || (value?.ok ? '已写入本地日历。' : '未写入日历。') }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      if (exec?.signal?.aborted) return { ok: false, error: '操作已取消', message: '未写入事项。' }
      const normalized = {
        ...args,
        id: args.id || randomUUID(),
        sourceUrl: args.sourceUrl || '',
        verifiedAt: args.verifiedAt || '',
        description: args.description || '',
        organizer: args.organizer || '',
        eligibility: args.eligibility || '',
        majors: args.majors || [], years: args.years || [], interests: args.interests || [], regions: args.regions || [],
        registrationStatus: args.registrationStatus || 'unknown', notes: args.notes || '', demo: args.demo || false,
        imageUrl: args.imageUrl || '', artist: args.artist || '', venue: args.venue || '',
        nodes: args.nodes.map((node, index) => ({
          ...node,
          id: node.id || `node-${index + 1}`,
          start: node.start || null,
          end: node.end || null,
          note: node.note || '',
          accuracy: inferAccuracy(node),
        })),
      }
      const seenNodes = new Set()
      normalized.nodes = normalized.nodes.filter(node => {
        const key = [node.type, node.start || '', node.end || ''].join('|')
        if (seenNodes.has(key)) return false
        seenNodes.add(key)
        return true
      })
      try {
        const result = await store.addItem(normalized)
        const item = result.items.find(entry => entry.id === normalized.id)
        const labels = [...new Set(item.nodes.map(node => node.confidence === 'pending_confirmation' ? '待确认' : node.confidence === 'predicted' ? '预测' : node.confidence === 'official_confirmed' ? '官方已确认' : '日期未知'))]
        const precisionNames = { exact: '到日', range: '时间窗', month: '到月', year: '到年', unknown: '无日期' }
        const precisionSummary = [...new Set(item.nodes.map(node => precisionNames[nodePrecision(node)] || '无日期'))].join('、')
        return { ok: true, item, confidenceSummary: labels.join('、'), precisionSummary, message: `已在本地日历新增“${item.title}”；可信度：${labels.join('、')}；时间精度：${precisionSummary}。未访问来源链接。` }
      } catch (error) {
        const safeError = error.status === 400 ? error.message : '本地存储操作失败，请检查存储状态后重试。'
        return { ok: false, error: safeError, message: '未写入日历；请检查事项字段或本地存储状态后重试。' }
      }
    },
  }))
  return true
}

// ---------------------------------------------------------------------------
// 对话入口：插件自带一个 skill（skills/campus-calendar-add.md）。客户端点「问 Agent」
// 时向 /campus-calendar/draft 取一段草稿，再交给宿主 uiWorkspace 开新对话。
// 模型理解用户的话、追问缺失信息，最后调用 campus_calendar_add_item 写入本地。
// ---------------------------------------------------------------------------
const SKILL_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', 'skills')
const SKILL_FILE = join(SKILL_ROOT, 'campus-calendar-add.md')
const SKILL_NAME = 'campus-calendar-add'

let skillCache = null
export function readCalendarSkill(file = SKILL_FILE, root = SKILL_ROOT) {
  if (skillCache && file === SKILL_FILE) return skillCache
  const text = readFileSync(file, 'utf8')
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/)
  const field = key => (m ? (m[1].match(new RegExp(`^${key}:\\s*(.+)$`, 'm')) || [])[1]?.trim().replace(/^(["'])(.*)\1$/, '$2') : undefined)
  const name = field('name') || SKILL_NAME
  const description = field('description') || '把用户描述的校园赛事、证书考试整理成结构化事项并写入本机日历。'
  const skill = { name, description, body: m ? text.slice(m[0].length) : text, dir: root, path: join(root, `${name}.md`) }
  if (file === SKILL_FILE) skillCache = skill
  return skill
}

/**
 * 插件自带的 skill 提供方，形状与 DSH ctx.skills 的 provider 契约一致：
 * list() 给摘要，get(candidate) 给正文。rank 靠后，用户在 ~/.dsh/skills 里的同名 skill 优先。
 */
export function createCalendarSkillProvider(root = SKILL_ROOT) {
  const file = join(root, 'campus-calendar-add.md')
  const summary = () => {
    const skill = readCalendarSkill(file, root)
    return {
      name: skill.name, description: skill.description, path: skill.path,
      invocation: { modelInvocable: true, userInvocable: true },
      source: 'bundled', provider: 'campus-events-calendar', rank: 600, locator: skill.dir,
      resourceBase: { kind: 'directory', path: skill.dir },
    }
  }
  return {
    name: 'campus-events-calendar',
    async list() { return [summary()] },
    async get(candidate) {
      if (!candidate || candidate.name !== summary().name) return undefined
      const skill = readCalendarSkill(file, root)
      const content = `${skill.body.trim()}\n\n---\n\n## 在赛事日历插件里使用\n\n- 本 skill 的目录是 \`${skill.dir}\`。\n- 写入工具是 \`campus_calendar_add_item\`，只需结构化字段：一次一条。**先联网查这项赛事的官方公告再写**；查到具体日子用 accuracy=exact 并在 note 写清出处，官方只说到月份才降级用 month，只有多年稳定节奏才按规律推一天并标 predicted。\n- 写完后提醒用户回到「赛事日历」页点右上角刷新即可看到。\n`
      return { ...summary(), content }
    },
  }
}

const DRAFT_KINDS = ['plan', 'semester', 'add', 'ask']

/**
 * 生成填进输入框的草稿。草稿不直接发送：用户补完内容再发，模型按 skill 追问、落库。
 * kind: plan（问学业信息 → 生成一整份个人日历，默认）| semester（按学期铺一批）
 *       | add（记录单个指定事项）| ask（随便问）
 */
export function buildDraft({ kind = 'plan', text = '', today = new Date().toISOString().slice(0, 10) } = {}) {
  if (!DRAFT_KINDS.includes(kind)) kind = 'plan'
  const semesterText = String(text).trim()
  const todayLine = `今天是 ${today}。`
  const prompt = `我希望重新生成一版赛事与证书日历。请读取本插件已保存的个人档案，在内部复用专业、年级、地区、关注方向和目标进行个性化推荐；不要向我复述档案值，也不要向我逐项列出档案或重新询问已有信息。不要读取、引用或复述历史日历事项。若我本轮主动更正档案字段，以本轮为准。只在确有必要时逐轮询问本次生成的时间范围或尚缺偏好，每轮只问一个问题；若已有信息足以开始，请直接按 ${SKILL_NAME} Skill 核验与写入。仅将我本轮明确提出的档案更改保存。`

  if (kind === 'plan') {
    return [`/${SKILL_NAME} ${prompt}`, todayLine].join('\n')
  }
  if (kind === 'semester') {
    return [`/${SKILL_NAME} ${prompt}`, `本次时间范围：${semesterText || '请逐轮向我确认。'}`, todayLine].join('\n')
  }
  if (kind === 'ask') {
    return [
      `/${SKILL_NAME} 我有个日历相关的需求：`,
      '',
      '',
      '',
      `${todayLine}如果目标不明确，先问我一个问题再动手。`,
    ].join('\n')
  }
  return [
    `/${SKILL_NAME} 帮我把下面这件事记到赛事日历：`,
    '',
    '事项：',
    '报名 / 考试时间：',
    '官方链接（有就填）：',
    '',
    `${todayLine}我填完事项名之后，你先联网查这项赛事的官方公告（报名开始 / 报名截止 / 比赛或考试日期往往在不同月份），查到具体日子就按 accuracy=exact 写入并在 note 写清出处；官方只说到月份才用 accuracy=month；查不到就老实标待确认，不要编日期。`,
  ].join('\n')
}

export function createHandler({ store = createStore() } = {}) {
  return async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost')
    if (url.pathname !== '/campus-calendar' && !url.pathname.startsWith('/campus-calendar/')) return json(res, 404, { error: '未找到此接口' })
    const route = url.pathname.replace(/^\/campus-calendar\/?/, '')
    try {
      if (req.method === 'GET' && route === 'state') return json(res, 200, await store.readState())
      if (req.method === 'GET' && route === 'export.json') {
        res.setHeader('content-disposition', 'attachment; filename="campus-events-calendar.json"')
        return json(res, 200, await store.exportState())
      }
      if (req.method === 'GET' && route === 'export.ics') {
        const state = await store.readState()
        res.statusCode = 200
        res.setHeader('content-type', 'text/calendar; charset=utf-8')
        res.setHeader('content-disposition', 'attachment; filename="campus-events-calendar.ics"')
        return res.end(toIcs(state.items))
      }
      if (req.method === 'GET' && route === 'suggestions') {
        const state = await store.readState()
        const category = url.searchParams.get('category') || ''
        return json(res, 200, { items: buildSuggestions({ items: state.items, profile: state.profile, category: ['competition', 'certificate'].includes(category) ? category : '' }) })
      }
      if (req.method === 'GET' && route === 'draft') {
        const url = new URL(req.url, 'http://localhost')
        const kind = url.searchParams.get('kind') || 'add'
        const text = (url.searchParams.get('text') || '').slice(0, 500)
        return json(res, 200, { skill: SKILL_NAME, prompt: buildDraft({ kind, text }) })
      }
      // 导入会整份替换事项和档案 —— 和「合并重复」一样是破坏性操作，所以先备份。
      // 备份失败就直接抛，不进入替换：宁可这次导入失败，也不要出现「原数据没了、备份也没有」。
      if (req.method === 'POST' && route === 'import') {
        const incoming = await readJson(req)
        const backup = await store.backup('import')
        const state = await store.importState(incoming)
        return json(res, 200, { ...state, backup })
      }
      // 查重（只读）：界面上展示「这几条其实是同一个赛事」，不改数据
      if (req.method === 'GET' && route === 'duplicates') {
        const state = await store.readState()
        const { duplicates, auto } = groupItems(state.items)
        return json(res, 200, { duplicates: duplicates.map(plan => ({ ...plan, ...mergeSummary(plan, state.items) })), auto })
      }
      /**
       * 合并重复记录。请求体 { keys?: string[] }：只合并指定的组；不带 keys 就合并全部。
       * 写入前自动备份，合并结果与原文件都可以回退。
       */
      if (req.method === 'POST' && route === 'duplicates/merge') {
        const body = await readJson(req)
        return await store.transact(async () => {
          const state = await store.readState()
          const { duplicates } = groupItems(state.items)
          const wanted = Array.isArray(body.keys) && body.keys.length ? new Set(body.keys.map(String)) : null
          const plans = wanted ? duplicates.filter(plan => wanted.has(plan.key)) : duplicates
          if (!plans.length) return json(res, 200, { state, merged: [], backup: null })
          const { dataset, merged } = buildMergedDataset(state, plans)
          if (!merged.length) return json(res, 200, { state, merged: [], backup: null })
          const backup = await store.backup('merge')
          const saved = await store.writeState(dataset)
          return json(res, 200, { state: saved, merged: merged.map(item => ({ id: item.id, title: item.title, nodeCount: item.nodes.length })), backup })
        })
      }
      // 手动建组：把几条其实是同一赛事的记录并到一张卡上（不动它们的内容）
      if (req.method === 'POST' && route === 'items/group') {
        const body = await readJson(req)
        const primary = typeof body.primary === 'string' ? body.primary : ''
        const members = Array.isArray(body.members) ? body.members.map(String) : []
        if (!primary) return json(res, 400, { error: '缺少主卡事项 id' })
        return json(res, 200, await store.relink({ primary, members }))
      }
      // 改简称：月历格里显示的就是它
      if (req.method === 'POST' && route === 'items/alias') {
        const body = await readJson(req)
        const id = typeof body.id === 'string' ? body.id : ''
        if (!id) return json(res, 400, { error: '缺少事项 id' })
        return json(res, 200, await store.setAlias(id, typeof body.alias === 'string' ? body.alias.slice(0, 12) : ''))
      }
      // 标重要程度：1-4，0/null 表示回到自动推断
      if (req.method === 'POST' && route === 'items/level') {
        const body = await readJson(req)
        const id = typeof body.id === 'string' ? body.id : ''
        if (!id) return json(res, 400, { error: '缺少事项 id' })
        const level = body.level === null || body.level === undefined || body.level === 0 ? null : Number(body.level)
        if (level !== null && ![1, 2, 3, 4].includes(level)) return json(res, 400, { error: 'level 必须是 1-4' })
        return json(res, 200, await store.setNodeLevel(id, typeof body.nodeId === 'string' ? body.nodeId : '', level))
      }
      if (req.method === 'POST' && route === 'items/unlink') {
        const body = await readJson(req)
        const id = typeof body.id === 'string' ? body.id : ''
        if (!id) return json(res, 400, { error: '缺少事项 id' })
        return json(res, 200, await store.unlink(id))
      }
      if (req.method === 'POST' && route === 'state') return json(res, 200, await store.writeState(await readJson(req)))
      if (req.method === 'POST' && route === 'items') {
        const body = await readJson(req)
        return json(res, 200, await store.addItem(body.item))
      }
      if (req.method === 'POST' && route === 'memos') {
        const body = await readJson(req)
        const { date, title, description = '', level = 1 } = body
        if (!validDate(date) || typeof title !== 'string' || !title.trim() || title.length > 200 || typeof description !== 'string' || description.length > 2000 || ![1, 2, 3, 4].includes(level)) return json(res, 400, { error: '日期、标题、描述或等级无效' })
        return json(res, 200, await store.saveMemo({ date, title, description, level }))
      }
      if ((req.method === 'PUT' || req.method === 'DELETE') && route.startsWith('memos/')) {
        const id = decodeURIComponent(route.slice('memos/'.length))
        if (req.method === 'DELETE') return json(res, 200, await store.deleteMemo(id))
        const body = await readJson(req)
        const { date, title, description = '', level = 1 } = body
        if (!validDate(date) || typeof title !== 'string' || !title.trim() || title.length > 200 || typeof description !== 'string' || description.length > 2000 || ![1, 2, 3, 4].includes(level)) return json(res, 400, { error: '日期、标题、描述或等级无效' })
        return json(res, 200, await store.saveMemo({ id, date, title, description, level }))
      }
      if ((req.method === 'PUT' || req.method === 'DELETE') && route.startsWith('items/')) {
        const id = decodeURIComponent(route.slice('items/'.length))
        const state = await store.readState()
        const exists = state.items.some(item => item.id === id)
        if (!exists) return json(res, 404, { error: '事项不存在' })
        const body = req.method === 'PUT' ? await readJson(req) : null
        const items = req.method === 'DELETE' ? state.items.filter(item => item.id !== id) : state.items.map(item => item.id === id ? { ...body?.item, id } : item)
        const next = req.method === 'DELETE'
          ? { ...state, items, favorites: state.favorites.filter(value => value !== id), reminders: state.reminders.filter(value => value !== id) }
          : { ...state, items }
        return json(res, 200, await store.writeState(next))
      }
      return json(res, 404, { error: '未找到此接口' })
    } catch (error) {
      return json(res, error.status || 500, { error: error.message || '本地操作失败', ...(error.errors ? { errors: error.errors } : {}) })
    }
  }
}

export const name = 'dsh-campus-calendar'

function admissionFacts(req) {
  const host = req.headers?.host ?? 'localhost'
  const scheme = req.socket?.encrypted === true ? 'https' : 'http'
  let url
  try {
    url = new URL(req.url ?? '/', `${scheme}://${host}`).href
  } catch {
    url = `${scheme}://localhost/`
  }
  return { method: req.method ?? 'GET', headers: req.headers, socket: req.socket, url }
}

export function requestRejection(ctx, req, peer) {
  try {
    const connection = ctx.get('connection')
    if (typeof connection?.requestRejection === 'function') {
      return connection.requestRejection({ headers: req.headers })
    }
    if (peer !== null && typeof peer === 'object') return 0
    if (typeof connection?.admit === 'function') {
      const admission = connection.admit(admissionFacts(req))
      if (typeof admission?.rejection === 'number') return admission.rejection
      return admission !== undefined && admission !== null && typeof admission === 'object' ? 0 : 403
    }
  } catch {
    return 403
  }
  return 403
}

export default {
  inject: ['webServer', 'connection', 'connection.authentication', 'tools', 'skills'],
  async apply(ctx) {
    const store = createStore()
    if (ctx.tools?.register) {
      // 同时做两件事：工具先按宿主契约（本地 normalizer）立即注册，避免 dsh-tools 的异步解析
      // 拖住整个插件启动；解析成功后用真正的 defineTool 重新注册，宿主按名字覆盖即可。
      const registerCalendarTools = defineTool => {
        registerAddItemTool(ctx, { store, defineTool })
        registerSetProfileTool(ctx, { store, defineTool })
        registerGetProfileTool(ctx, { store, defineTool })
      }
      registerCalendarTools(normalizeToolSpec)
      resolveDefineTool().then(defineTool => {
        if (defineTool !== normalizeToolSpec) registerCalendarTools(defineTool)
      }).catch(() => {})
    }
    // 把自带 skill 注册给模型：用户在对话里提「赛事日历」时能命中，/campus-calendar-add 也能显式调用
    if (ctx.skills?.registerProvider) {
      ctx.effect(() => ctx.skills.registerProvider(() => createCalendarSkillProvider()), 'campus calendar add skill')
    }
    const route = createHandler({ store })
    const handler = (req, res, peer) => {
      const rejection = requestRejection(ctx, req, peer)
      if (rejection) return json(res, rejection, { error: '未授权' })
      return route(req, res)
    }
    ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: '/campus-calendar', auth: 'required', handler }), 'campus events calendar API')
  },
}
