/**
 * 大屏接口数据源（单例）
 *
 * 只负责「怎么调接口、拿到什么原始数据」，不关心 mock，也不做页面结构适配。
 * 适配（把接口结构转成组件结构、无接口模块走 mock）统一在 useRegionData.ts 的 useScaledData() 里做。
 */
import { computed, ref } from 'vue'
import * as dashboardApi from '../api/dashboard'
import { NoPermissionError } from '../api/request'
import { apiConfig } from '../config/api'
import type {
  AccessListVO,
  AccessLoginNumVO,
  AccessTrendVO,
  BasicDataOverviewVO,
  DataFillRateVO,
  DeptUserEntity,
  FillCountVO,
  NationalReportVO,
  PageResult,
  RegionNode,
  ReportStatsVO,
  TaskMonitorDTO,
  UserSituationVO
} from '../types/api'

/** 级联选择器选项 */
export interface RegionCascaderOption {
  value: string
  label: string
  children?: RegionCascaderOption[]
}

/* ------------------------------------------------------------------ *
 * 模块级单例状态（三个面板共享同一份数据）
 * ------------------------------------------------------------------ */

const regionCode = ref('')
const regionRoot = ref<RegionNode | null>(null)
const regionCascaderOptions = ref<RegionCascaderOption[]>([])
/** 旗县区账号的「所属盟市」名称：区划树只有本级节点时，用 parentCode 反查得到 */
const parentRegionName = ref('')

/**
 * 国标区划代码 → 层级：2 位自治区 / 4 位盟市 / 6 位旗县区 / 9 位镇街 / 12 位村社。
 * 后端可能返回补零到 12 位的代码，先去掉尾部补零再按有效位数判断；
 * 非国标代码（内部 ID）返回 0，交给 grade 字段判断。
 */
function gradeFromRegionCode(code: string): number {
  const digits = String(code ?? '').replace(/\D/g, '')
  if (!digits.startsWith('15')) return 0
  const len = digits.replace(/0+$/, '').length
  if (len <= 2) return 2
  if (len <= 4) return 3
  if (len <= 6) return 4
  if (len <= 9) return 5
  return 6
}

/**
 * 登录账号层级（区划树根节点）：自治区=2 / 盟市=3 / 旗县区=4。
 * 直接登录盟市/旗县区账号时，树根就是本级、级联路径长度恒为 1，
 * 因此只能按树根节点判断，不能用路径长度，也不能随下钻变化。
 */
function resolveAccountGrade(node: RegionNode | null): number {
  if (!node) return 2 // mock 模式的树根为「内蒙古自治区」
  return gradeFromRegionCode(node.regionCode) || getNodeGrade(node)
}

const accountRegionGrade = computed(() => resolveAccountGrade(regionRoot.value))

/** 国标区划代码前 4 位 → 盟市名称（父级接口不可用时的兜底，只覆盖内蒙古 12 个盟市） */
const LEAGUE_CITY_NAME_BY_PREFIX: Record<string, string> = {
  '1501': '呼和浩特市',
  '1502': '包头市',
  '1503': '乌海市',
  '1504': '赤峰市',
  '1505': '通辽市',
  '1506': '鄂尔多斯市',
  '1507': '呼伦贝尔市',
  '1508': '巴彦淖尔市',
  '1509': '乌兰察布市',
  '1522': '兴安盟',
  '1525': '锡林郭勒盟',
  '1529': '阿拉善盟'
}

function leagueCityNameFromCode(code: string): string {
  const digits = String(code ?? '').replace(/\D/g, '')
  return digits.length >= 4 ? LEAGUE_CITY_NAME_BY_PREFIX[digits.slice(0, 4)] ?? '' : ''
}

const userSituation = ref<UserSituationVO | null>(null)
const reportStats = ref<ReportStatsVO | null>(null)
const fillRate = ref<DataFillRateVO | null>(null)
const accessTrend = ref<AccessTrendVO | null>(null)
/** 地区使用情况（getAccessList queryType=region），点击「市级」tab 时才加载 */
const accessRegionList = ref<AccessListVO | null>(null)
/** 部门使用情况（getAccessList queryType=dept），点击「部门」tab 或打开部门访问弹窗时才加载 */
const accessDeptList = ref<AccessListVO | null>(null)
const accessList = computed<AccessListVO | null>(() => {
  if (!accessRegionList.value && !accessDeptList.value) return null
  return mergeAccessList(accessRegionList.value, accessDeptList.value)
})
const accessLoginNum = ref<AccessLoginNumVO | null>(null)
const basicData = ref<BasicDataOverviewVO | null>(null)
const deptTopPage = ref<PageResult<DeptUserEntity> | null>(null)
/** 自治区报表（getFillCount isExtended=false）与基层精简保留清单（isExtended=true） */
const autonomousFillCount = ref<FillCountVO | null>(null)
const simplifyFillCount = ref<FillCountVO | null>(null)
const regionDataLoading = ref(false)
const globalDataLoading = ref(false)
const accessTimeLoading = ref(false)

/** 系统使用情况「地区/部门」查询周期：'' 昨日 / week / month / quarter / year */
const accessTimeType = ref('week')

/* ------------------------------------------------------------------ *
 * 工具
 * ------------------------------------------------------------------ */

function settledValue<T>(result: PromiseSettledResult<T>): T | null {
  return result.status === 'fulfilled' ? result.value : null
}

function hasPermissionError(results: PromiseSettledResult<unknown>[]): boolean {
  return results.some(
    (r) => r.status === 'rejected' && r.reason instanceof NoPermissionError
  )
}

function getNodeGrade(node: RegionNode): number {
  // grade 可能是空字符串，或旧文档里的错拼字段 gdrade；两者都要兼容
  const raw = String(node.grade || node.gdrade || '').trim()
  const grade = Number(raw)
  if (Number.isFinite(grade) && grade >= 1 && grade <= 6) return grade
  // 字段缺失/非法时按国标区划代码推断，实在推断不出按自治区（全展示）保守处理
  return gradeFromRegionCode(node.regionCode) || 2
}

function trimRegionTree(node: RegionNode, maxDepth: number, depth = 1): RegionNode {
  const children =
    depth >= maxDepth ? [] : (node.childrens || []).map((child) => trimRegionTree(child, maxDepth, depth + 1))

  return {
    ...node,
    grade: String(getNodeGrade(node)),
    childrens: children
  }
}

function findRegionPath(node: RegionNode | null, code: string): string[] {
  if (!node || !code) return []
  if (node.regionCode === code) return [node.regionCode]

  for (const child of node.childrens || []) {
    const childPath = findRegionPath(child, code)
    if (childPath.length) return [node.regionCode, ...childPath]
  }

  return []
}

function toCascaderOption(node: RegionNode): RegionCascaderOption {
  const children = (node.childrens || []).map(toCascaderOption)
  return {
    value: node.regionCode,
    label: node.regionName,
    ...(children.length ? { children } : {})
  }
}

/** 在（未裁剪的）区划树里按 regionCode 找节点 */
function findRegionNodeByCode(node: RegionNode | null, code: string): RegionNode | null {
  if (!node || !code) return null
  if (node.regionCode === code) return node
  for (const child of node.childrens || []) {
    const found = findRegionNodeByCode(child, code)
    if (found) return found
  }
  return null
}

/** 按级联路径找节点，用于读取真实 grade */
function findRegionNodeByPath(node: RegionNode | null, path: string[]): RegionNode | null {
  if (!node || !path.length || node.regionCode !== path[0]) return null
  if (path.length === 1) return node
  for (const child of node.childrens || []) {
    const found = findRegionNodeByPath(child, path.slice(1))
    if (found) return found
  }
  return null
}

/** 当前选中区划的层级（自治区 2 / 盟市 3 / 旗县区 4 / 更下级 5…） */
function resolveRegionGrade(path: string[]): number {
  const root = regionRoot.value
  if (!root || !apiConfig.useApi || !path.length) {
    // mock 模式：树根为自治区，层级 = 2 + 路径深度 - 1
    return 2 + Math.max(0, path.length - 1)
  }
  const node = findRegionNodeByPath(root, path)
  if (node) return getNodeGrade(node)
  // 兜底：节点不在树里时按根层级 + 深度推算
  return getNodeGrade(root) + Math.max(0, path.length - 1)
}

/** 旗县区账号：用 parentCode 反查所属盟市名称，失败时静默降级 */
async function resolveParentRegionName(node: RegionNode): Promise<void> {
  const raw = node as RegionNode & { parentName?: string; parentRegionName?: string }
  const inlineName = raw.parentName || raw.parentRegionName
  if (inlineName) {
    parentRegionName.value = String(inlineName)
    return
  }
  const parentCode = node.parentCode
  if (!parentCode || parentCode === node.regionCode) {
    parentRegionName.value = ''
    return
  }
  try {
    const parentTree = await dashboardApi.getRegionTree(parentCode, true)
    const parentNode = findRegionNodeByCode(parentTree, parentCode)
    parentRegionName.value = parentNode?.regionName || leagueCityNameFromCode(parentCode)
  } catch {
    // 上级区划可能无权限：用国标代码兜底，仍失败则标题只显示本级名称
    parentRegionName.value = leagueCityNameFromCode(parentCode) || leagueCityNameFromCode(node.regionCode)
  }
}

function mergeAccessList(
  regionRes: AccessListVO | null,
  deptRes: AccessListVO | null
): AccessListVO | null {
  if (!regionRes && !deptRes) return null

  return {
    organInfo: deptRes?.organInfo ?? regionRes?.organInfo ?? [],
    regionInfo: regionRes?.regionInfo ?? deptRes?.regionInfo ?? [],
    startDate: regionRes?.startDate ?? deptRes?.startDate ?? '',
    endDate: regionRes?.endDate ?? deptRes?.endDate ?? ''
  }
}

/* ------------------------------------------------------------------ *
 * 区划树
 * ------------------------------------------------------------------ */

/**
 * 初始化区划树（一次拉全树，默认到旗县区级）
 * @returns 默认选中的区划路径（根节点）
 */
export async function initRegionTree(): Promise<string[]> {
  const rawRoot = await dashboardApi.getRegionTree()
  const root = rawRoot ? trimRegionTree(rawRoot, Math.max(1, 5 - getNodeGrade(rawRoot))) : null
  regionRoot.value = root
  regionCascaderOptions.value = root ? [toCascaderOption(root)] : []
  parentRegionName.value = ''
  // 旗县区账号的树根就是本级，标题要补「所属盟市」，异步反查一次（不阻塞首屏）
  if (rawRoot && resolveAccountGrade(rawRoot) >= 4) void resolveParentRegionName(rawRoot)
  return root ? findRegionPath(root, root.regionCode) : []
}

/* ------------------------------------------------------------------ *
 * 区划相关数据（带 regionCode 参数）
 * ------------------------------------------------------------------ */

/**
 * 加载与区划相关的数据
 * @returns 是否具备该区划权限（false 时调用方应回退区划选择）
 */
export async function loadRegionData(code: string): Promise<boolean> {
  regionCode.value = code
  // 区划变了，地区/部门使用情况需按新区划重新点击加载
  accessRegionList.value = null
  accessDeptList.value = null
  regionDataLoading.value = true
  try {
    const results = await Promise.allSettled([
      dashboardApi.getUserSituation(code),
      dashboardApi.getDataFillRate(code),
      dashboardApi.getDaPingBasicDataOverview(code),
      dashboardApi.getDeptUserCount(1, 6, code)
    ])

    userSituation.value = settledValue(results[0] as PromiseSettledResult<UserSituationVO>)
    fillRate.value = settledValue(results[1] as PromiseSettledResult<DataFillRateVO>)
    basicData.value = settledValue(results[2] as PromiseSettledResult<BasicDataOverviewVO>)
    deptTopPage.value = settledValue(
      results[3] as PromiseSettledResult<PageResult<DeptUserEntity>>
    )

    return !hasPermissionError(results)
  } finally {
    regionDataLoading.value = false
  }
}

/* ------------------------------------------------------------------ *
 * 全局数据（按当前选中区划 regionCode 过滤）
 * ------------------------------------------------------------------ */

/** 加载报表统计、系统使用趋势等数据（带当前区划 regionCode） */
export async function loadGlobalData(): Promise<void> {
  const code = regionCode.value
  globalDataLoading.value = true
  try {
    const results = await Promise.allSettled([
      dashboardApi.getReportStats('country', code),
      dashboardApi.getAccessTrend(code),
      dashboardApi.getAccessLoginNum(code),
      // 自治区报表 / 基层精简保留清单：同一接口按 isExtended 取两份
      dashboardApi.getFillCount(code, false),
      dashboardApi.getFillCount(code, true)
    ])

    reportStats.value = settledValue(results[0] as PromiseSettledResult<ReportStatsVO>)
    accessTrend.value = settledValue(results[1] as PromiseSettledResult<AccessTrendVO>)
    accessLoginNum.value = settledValue(results[2] as PromiseSettledResult<AccessLoginNumVO>)
    autonomousFillCount.value = settledValue(results[3] as PromiseSettledResult<FillCountVO>)
    simplifyFillCount.value = settledValue(results[4] as PromiseSettledResult<FillCountVO>)
  } finally {
    globalDataLoading.value = false
  }
}

/** 拉取单路使用情况并写入对应缓存 */
async function fetchAccessInto(type: 'region' | 'dept'): Promise<void> {
  try {
    const res = await dashboardApi.getAccessList(accessTimeType.value, type, regionCode.value)
    if (type === 'region') accessRegionList.value = res
    else accessDeptList.value = res
  } catch {
    if (type === 'region') accessRegionList.value = null
    else accessDeptList.value = null
  }
}

/** 点击「市级 / 部门」tab 时按需拉取对应的使用情况数据 */
export async function loadAccessList(type: 'region' | 'dept'): Promise<void> {
  if (!apiConfig.useApi) return
  accessTimeLoading.value = true
  try {
    await fetchAccessInto(type)
  } finally {
    accessTimeLoading.value = false
  }
}

/** 切换「地区/部门使用情况」的查询周期：只重拉已加载过的路，没点过 tab 的仍等点击 */
export async function setAccessTimeType(timeType: string): Promise<void> {
  accessTimeType.value = timeType
  const types: Array<'region' | 'dept'> = []
  if (accessRegionList.value) types.push('region')
  if (accessDeptList.value) types.push('dept')
  if (!types.length || !apiConfig.useApi) return
  accessTimeLoading.value = true
  try {
    await Promise.all(types.map((type) => fetchAccessInto(type)))
  } finally {
    accessTimeLoading.value = false
  }
}

/** 首次加载 */
export async function loadAll(code: string): Promise<void> {
  await Promise.allSettled([loadRegionData(code), loadGlobalData()])
}

/** 手动刷新：重拉当前区划的全部数据 */
export async function refreshAll(): Promise<void> {
  await loadAll(regionCode.value)
}

/* ------------------------------------------------------------------ *
 * 弹窗分页查询（纯接口调用，mock 回退由适配层决定）
 * ------------------------------------------------------------------ */

/** 用户部门分布统计（分页） */
export function fetchDeptUserPage(
  pageNum: number,
  pageSize: number
): Promise<PageResult<DeptUserEntity> | null> {
  return dashboardApi
    .getDeptUserCount(pageNum, pageSize, regionCode.value)
    .then((res) => res ?? null)
    .catch(() => null)
}

/** 国家报表列表（接口无分页，返回全量） */
export function fetchReportList(): Promise<NationalReportVO[]> {
  return dashboardApi
    .getReportListStats(regionCode.value)
    .then((res) => res ?? [])
    .catch(() => [] as NationalReportVO[])
}

/** 国家任务列表（分页） */
export function fetchTaskPage(
  pageNum: number,
  pageSize: number
): Promise<PageResult<TaskMonitorDTO> | null> {
  return dashboardApi
    .getNationalTaskList(pageNum, pageSize, 'country', regionCode.value)
    .then((res) => res ?? null)
    .catch(() => null)
}

/* ------------------------------------------------------------------ *
 * 对外
 * ------------------------------------------------------------------ */

export function useDashboardApi() {
  return {
    // 区划
    regionCode,
    regionRoot,
    regionCascaderOptions,
    accountRegionGrade,
    parentRegionName,
    getRegionGrade: resolveRegionGrade,
    getRegionPath: (code: string) => findRegionPath(regionRoot.value, code),
    initRegionTree,
    loadRegionData,
    // 主数据
    userSituation,
    reportStats,
    fillRate,
    accessTrend,
    accessList,
    accessLoginNum,
    basicData,
    deptTopPage,
    autonomousFillCount,
    simplifyFillCount,
    accessTimeType,
    regionDataLoading,
    globalDataLoading,
    accessTimeLoading,
    // 加载 / 刷新
    loadGlobalData,
    loadAccessList,
    setAccessTimeType,
    loadAll,
    refreshAll,
    // 使用情况按需缓存（用于判断是否已加载）
    accessRegionList,
    accessDeptList,
    // 分页
    fetchDeptUserPage,
    fetchReportList,
    fetchTaskPage
  }
}
