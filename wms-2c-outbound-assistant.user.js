// ==UserScript==
// @name         Lecangs WMS 2C Outbound Assistant
// @namespace    lecangs.wms.outbound-assistant
// @version      1.14.0
// @description  View-only: Large Parcel 2C dashboard (stages, completion, hourly work), suggested picking-task priorities and waves, load per picker and per carrier. It only reads; it never changes WMS.
// @homepageURL  https://github.com/conanlee007/warehouse-userscripts
// @updateURL    https://raw.githubusercontent.com/conanlee007/warehouse-userscripts/main/wms-2c-outbound-assistant.user.js
// @downloadURL  https://raw.githubusercontent.com/conanlee007/warehouse-userscripts/main/wms-2c-outbound-assistant.user.js
// @match        https://wms.lecangs.com/*
// @run-at       document-idle
// @inject-into  content
// @grant        none
// @noframes
// ==/UserScript==

/* v1.2 merges the former "WMS 2C Board" script in as the first tab, 2C Dashboard. That tab re-reads its counts on a timer
 * (1 min by default, can be switched off) while it is showing. The picker, packer and carrier tabs re-read every 2 min while showing
 * in a visible browser tab, never more often than once a minute (see MIN_GAP_MS). The priority and wave tabs read only when opened
 * or when Refresh is pressed.
 * What this script reads:
 *   GET  /api/warehouse/get                               the warehouse the session is on
 *   GET  /api/wmsCarrier/getWmsCarrierList, /getDirectsCascader/{id}   carriers and their lines
 *   POST /api/outbound/pick/queryPickTaskByPage           picking tasks (Unassigned, Awaiting Pick, Picking, completed today)
 *   POST /api/i18n/enums?enumClazz=OutboundDeadlineEnum   the options of the WMS "Outbound deadline" filter (to find "Overdue tomorrow" = due today)
 *   POST /api/outbound/pack/pageSearch, /statusCount       pack tasks (packer tab): open ones, and those finished today
 *   POST /api/outbound/pick/queryPickDetail               the locations of one picking task; asked once per task, then kept on this computer
 *   POST /api/outbound/order/2c/pageSearch                the orders of one picking task (searched by Pick#), for their created time; only under
 *                                                         "Oldest order first", asked once per task, then kept on this computer
 *   POST /api/outbound/wave/analysis/countOrder, /queryByPage, /summaryAll   the pool waiting to be waved
 *   POST /api/outbound/wave/getOutboundWaveTaskListForPage   wave history
 *   POST /api/outbound/order/2c/countGroupByStatus, /api/dash/view/orderCompletion, /api/dash/view/queryOutboundHourDimension   dashboard counts
 * This is the view-only build: it writes nothing. The apply / wave buttons are switched off and the two write addresses are removed from this file.
 * It never switches the warehouse, and it stops if the warehouse changed since the data was read. */
(function () {
  'use strict';

  /* View-only build switch. The published (GitHub) copy is generated with this set to true: it shows everything
     but has no button that changes WMS, and requests to the two write addresses are refused. */
  var VIEW_ONLY = true;
  var SUM_BUSY = false;   // true while the Summary button walks through the warehouses (here or in another tab): nothing else may read meanwhile
  var HOST_ID = 'wms-2c-assistant-host';
  if (window.top !== window.self || document.getElementById(HOST_ID)) return;

  var FAB_KEY = 'wms2cAssistant.fab', PREF_KEY = 'wms2cAssistant.prefs', TRIAL_KEY = 'wms2cAssistant.trial', LOG_KEY = 'wms2cAssistant.log', VISIT_KEY = 'wms2cAssistant.visits', FIRST_KEY = 'wms2cAssistant.firstOrder';
  var PAGE_PICK = 100;            // picking tasks per request, as the page does
  var POOL = 4;                   // requests in flight at once
  var FIRST_POOL = 3, PAGE_ORDER = 100;   // order-list requests in flight at once (one per new picking task), orders per request as the page does
  var VISIT_POOL = 3;             // pick-detail requests in flight at once (one per multi-location task, once a day)
  var STALE_MS = 3 * 60 * 1000;   // data older than this is re-read before anything is submitted
  var CHUNK = 50;                 // (unused in the view-only build)
  var LOG_KEEP = 200;             // log entries kept on this computer
  var TRIAL_SOFT_MAX = 100;       // first wave made with this tool: bigger than this needs an extra tick
  /* Picker / packer / carrier tabs: how often WMS is asked. Many people may have this open at once, so:
     - never read again sooner than MIN_GAP_MS, however often Refresh is pressed (the stored data is shown instead);
     - re-read by itself every AUTO_MS, only while the tab is showing in a visible browser tab;
     - finished tasks are read in full at most every DONE_EVERY_MS; in between only the open ones are read;
     - a request slower than SLOW_MS, or a failed read, doubles all three (up to x SLOW_MAX) until a normal read. */
  var MIN_GAP_MS = 60 * 1000, AUTO_MS = 2 * 60 * 1000, DONE_EVERY_MS = 5 * 60 * 1000, SLOW_MS = 4000, SLOW_MAX = 8;
  var WAVE_POLL_MS = 3000, WAVE_POLL_MAX = 12;   // after a wave is submitted, look for its result this often / this many times

  var U = {
    wh: '/api/warehouse/get',
    carriers: '/api/wmsCarrier/getWmsCarrierList?onlyDefault=false',
    tree: '/api/wmsCarrier/getDirectsCascader/',
    pickPage: '/api/outbound/pick/queryPickTaskByPage',
    pickDetail: '/api/outbound/pick/queryPickDetail',
    orderPage: '/api/outbound/order/2c/pageSearch',
    enums: '/api/i18n/enums?enumClazz=',
    packPage: '/api/outbound/pack/pageSearch',
    packCount: '/api/outbound/pack/statusCount',
    adjust: '',
    count: '/api/outbound/wave/analysis/countOrder',
    poolPage: '/api/outbound/wave/analysis/queryByPage',
    summaryAll: '/api/outbound/wave/analysis/summaryAll',
    execute: '',
    waveHist: '/api/outbound/wave/getOutboundWaveTaskListForPage'
  };

  /* Priority levels as WMS stores them, highest first. SEND is the value posted for each level.
     The WMS front-end code lists Very Urgent as "VERY_URGENT " with a trailing space, but the server rejects
     that spelling with error 99999 ("Sorry, the system went wrong"); checked 2026-11-28 with the read-only
     priority filter of the picking list, which accepts "VERY_URGENT" and fails on "VERY_URGENT ". So: no space. */
  var LEVELS = ['VERY_URGENT', 'URGENT', 'NORMAL', 'TRIVIAL'];
  var RANK = { VERY_URGENT: 3, URGENT: 2, NORMAL: 1, TRIVIAL: 0 };
  var SEND = { VERY_URGENT: 'VERY_URGENT', URGENT: 'URGENT', NORMAL: 'NORMAL', TRIVIAL: 'TRIVIAL' };
  var LNAME = { VERY_URGENT: 'Very Urgent', URGENT: 'Urgent', NORMAL: 'Normal', TRIVIAL: 'Low' };
  var LCLS = { VERY_URGENT: 'vu', URGENT: 'u', NORMAL: 'n', TRIVIAL: 'l' };

  var DEFAULT_RULES = { strategy: 'overdue', focus: '', ageTop: '', hotLines: ['HOT(Priority)'], singleSkuMax: 1, thirdFirst: true, includeDown: true, waveQty: [10, 5], split: ['FedEx / Local hub'] };

  var TEXT = {
    zh: {
      fab: '出库助手', title: '2C 出库助手', refresh: '刷新', close: '关闭', rules: '规则设置', readAt: '读取于', whTime: '仓库当地时间', onDemand: '只在打开和点刷新时读取',
      totalP: '合计', byCarrierP: '按快递分（打包单）', tabPacker: '打包员', packersToday: '今天打包的人', packingNow: '正在打包', stillPack: '还要打包', eachPacker: '每个打包员', packerSub: '点列头排序，再点一次反过来 · 点一行看他的打包单',
      cPacker: '打包员', cPacking: '正在打包', cPackTask: '打包单', noPacker: '未开始（还没有打包人）', idlePg: '打包中', lastTipP: '他今天最后一张完成的打包单的结束时间', idleTipP: '距离他最后一张打包单结束过去了多久；有单正在打包时不算', idleNoteP: '空闲 = 距离他最后一张打包单结束过去了多久，只在他名下没有正在打包的单时计算，休息和吃饭也算在内。', firstTipP: '今天第一张打包单的开始时间',
      packNote: '开始时间 = 他今天第一张打包单的开始时间。今天已完成 = 今天完成的打包单，不管哪天创建（往前看 7 天）。C / NC 取 WMS 打包单上的值，没有就不显示。SKU 数取自对应的拣货单，"·" 表示还不知道。',
      justDone: '刚完成', justDoneTip: '两次读取之间完成的；准确的结束时间在下一次完整读取后出现（最多 5 分钟）',
      tooSoon: '{n} 秒前刚读过，{m} 秒后可以再读（多人同时使用时减轻 WMS 负担）。现在显示的是上次读到的数据。', autoEvery: '这个页签显示时每 {n} 分钟自动刷新', slowNote: 'WMS 响应慢，已自动放慢',
      focus: '快递侧重', fcNone: '不侧重', fcFirst: '先做 {n}', holdBar: '{h} 已暂停：{h} 的拣货单全部建议降到 Low，也不建议给 {h} 汇波。场地腾出来以后，切回"不侧重"再执行一次。', rfRest: '其他', rfHold: '{h} 全部（暂停）',
      whyHold: '{n} 暂停', whyGo: '正常做', gHold: '暂停 {h}，降到', holdLow: '{n} 还没降到 Low', sugHold: '{n} 暂停，不建议汇波', onHold: '暂停', askFocus: '快递侧重已打开：先做 {f}，{h} 的拣货单全部降到 Low。',
      strat: '策略', stOver: '超时优先', stEff: '效率优先', ro1: '已超时', ro2: '今天到期（明天超时）', ro3: '没到期的：SKU 不超过 {n} 个，或线路是', dueToday: '今天到期', whyRest: '没到期，不是 HOT，{n} 个 SKU',
      mustFirstO: '已超时、还不是最急', dueLow: '今天到期还没到 Urgent', dueVia: '"今天到期"取自 WMS 出库截止筛选的选项', effOnly: '（只用于"效率优先"策略）',
      dueNone: 'WMS 的出库截止选项里没找到"明天超时"，所以"今天到期"这一档是空的。WMS 给出的选项：', dueFail: '读不到 WMS 的出库截止选项，所以"今天到期"这一档是空的。', dueRead: '按"今天到期"筛选时 WMS 报错，所以这一档是空的，其他照常。WMS 的提示：',
      dueAll: '所有拣货单都被 WMS 算成今天到期（也可能是筛选没有生效），这个标记分不出先后，所以"今天到期"这一档留空。可以在 WMS 拣货单列表用"出库截止"筛选核对。',
      fabTip: '点击打开；按住拖动可以挪位置', vo: '只读版', voNote: '只读版：只显示数据，不调优先级，也不汇波。',
      tabBoard: '2C 看板', titleS: '2C 出库助手', sortBy: '排序', hiLo: '从多到少', loHi: '从少到多', taken: '张已领', showMore: '再显示 {n} 张', showLess: '收起', ruleTap: '四档规则，点开看', waveDesk: '手机上只显示建议；汇波请在电脑上做。', allS: '全选', auto: '自动刷新', off: '关闭', pickingNow: '正在拣货', tabPrio: '拣货优先级', tabWave: '汇波', tabLog: '操作记录', loading: '读取中', notRead: '还没有读取，点"刷新"。',
      signIn: '未登录或会话已失效。请先登录 WMS，再点刷新。', whChanged: 'WMS 当前仓库变了，已按新仓库重新读取，请重新核对：', staleReloaded: '数据超过 3 分钟，已重新读取并重新计算。请再核对一遍，然后再点执行。',
      await: '待拣', unassigned: '未分配', tasks: '张', orders: '单', pickers: '个拣货员', mustFirst: '超时且单 SKU、还不是最急', singleLow: '单 SKU 还没到 Urgent', hot: 'HOT', overdue: '已超时', toChange: '建议调整', restOk: '其余不用动',
      curRule: '当前规则', rule1: '已超时，且 SKU 不超过 {n} 个', rule2: '其余 SKU 不超过 {n} 个的', rule3: '剩下的超时单，和线路是', rule4: '其他', editRule: '修改规则',
      run: '执行选中的 {n} 张', runTrial: '首次试运行：只提交 1 张', undo: '撤销上一次', lastRun: '上一次', none: '无',
      trialPrio: '首次试运行：调整优先级的接口参数是从 WMS 前端代码里读出来的，还没在这台电脑上成功过。这次只会提交选中的第 1 张，核对成功后才开放批量。',
      trialOk: '试运行成功：WMS 已按预期改了优先级。现在可以批量执行。', trialBad: '试运行没有通过：提交后重新读取，优先级没有变成预期的档位。批量功能保持关闭，请把这条信息告诉开发者。',
      gUp: '升到', gTo: '调到', gDown: '降级', selAll: '全选这一组', inclDown: '建议里包含降级', noChange: '不用调的', show: '展开', hide: '收起', nothing: '没有需要调整的拣货单。',
      cTask: '拣货单', cWave: '波次', cLine: '快递 / 线路', cOrders: '订单', cSku: 'SKU', cDens: '每 SKU 单数', cZone: '库区', cLevel: '层高', cState: '状态', cPicker: '拣货员', cChange: '当前 → 建议', cWhy: '原因',
      whySingle: '{n} 个 SKU', whyMulti: '{n} 个 SKU', whyOther: '没超时、不是 HOT、{n} 个 SKU',
      ageTopL: 'Very Urgent 截止日期', ageTopNone: '只有最早一天', raTop: '订单日期', raNext: '下一个日期', ageUn: '还没分配 · 订单日期到 {n} 为止', stAge: '订单日期优先', stAgeS: '订单日期优先', ra1: '最早的订单日期', ra2: '第二早的日期', ra3: '第三早的日期', ra4: '更晚的日期', ageWhy: '最早订单', ageTop: '最早一天还没到最高', ageRead: '已读到订单日期', ageReading: '正在读订单日期',
      ageVia: '订单日期 = 拣货单里最早一张订单的创建时间（WMS 2C 出库单列表按拣货单号查）。每张拣货单只读一次，存在这台电脑上。', ageFail: '{n} 张拣货单的订单日期没读到，保持原级别；点刷新会再读。',
      ageBad: '按拣货单号查订单时，WMS 返回的订单数远多于拣货单里的订单数，说明筛选没有生效，订单日期读不出来。所有拣货单保持原级别。',
      dlgPrio: '确认调整优先级', dlgUndo: '确认撤销上一次调整', wh: '仓库', total: '合计', cancel: '取消', submit: '确认提交', submitWave: '确认汇波', ok: '知道了',
      warnPrio: '提交后会立刻改到 WMS 上。执行完会重新读取核对，可以用"撤销上一次"改回去。', oneTask: '首次试运行，只提交这 1 张', excluded: '不含 AGV 和紧急拣货任务',
      resPrio: '调整结果', sent: '已提交', verified: '核对一致', mismatch: '没有变成预期档位', gone: '已不在待拣 / 未分配（可能已开始拣货）', failed: '提交失败',
      undoNone: '没有可以撤销的记录。', undoSkip: '已经不在原档位或已开始拣货的会跳过。', undone: '已撤销',
      poolAll: '待汇波（大件单品）', poolSame: '和 Create Wave(L) 页面同一个范围', poolOver: '其中已超时', mustToday: '当天必须赶上', wavedToday: '今天已汇波', waves: '波', pickTasks: '张拣货单', sugWaves: '建议的波次', sugOrder: '先超时，再今天到期，再大单',
      poolTitle: '待汇波的池子', poolSub: '按线路；拆 C / NC 的线路各占一行', cPool: '待汇波', perSku: '每 SKU', one: '1 单', sugTitle: '建议的波次', sugSub: '从上往下做；一次执行一波', preview: '预览并汇波',
      qty: 'Products QTY ≥ {n}', skus: '个 SKU', avg: '平均每 SKU', sugNote: '零散单（每 SKU 不到 {n} 单）不主动建议，上表看得到数量；需要时在"规则设置"里把门槛调低。', noPool: '没有待汇波的单。', noSug: '按当前规则没有建议的波次。',
      dlgWave: '确认汇波', line: '线路', cond: '条件', condBase: '大件单品 · Brand New · 无 Pack Slip', warnWave: '数量来自 WMS 的汇总接口。提交后 WMS 会生成波次和拣货单；汇完这里会显示成功、失败和缺货的 SKU。',
      trialWave: '这是第一次用本工具汇波，汇波接口的参数是从 WMS 前端代码里读出来的，还没在这台电脑上成功过。建议先选订单数最少的一波试。', trialTick: '我知道这是第一次，仍然要汇这一波',
      waveEmpty: 'WMS 汇总接口返回这一波没有可汇的单，池子可能刚被别人汇过。已重新读取。', waving: '已提交，正在等 WMS 生成波次', resWave: '汇波结果', waveNo: '波次号', waved: '成功', waveFail: '失败', lack: '缺货 SKU', waveUnknown: '已提交，但 30 多秒内没在波次历史里找到新波次。请到 Wave History 页面确认，不要重复提交。',
      logEmpty: '还没有操作记录。', logOnly: '只存在这台电脑上', cTime: '时间', cOp: '操作', cWhat: '内容', cRes: '结果', opPrio: '调整优先级', opUndo: '撤销', opWave: '汇波', allOk: '全部成功',
      sHot: 'HOT 线路（逗号分隔）', sSingle: 'SKU 不超过几个算"单 SKU 拣货单"', sThird: '剩下的超时单和 HOT 单排在其他单前面（设为 Normal，其他单设为 Low）。不勾则反过来', sQty: '汇波的 Products QTY 门槛（从大到小，逗号分隔）', sSplit: '要分 C / NC 汇波的线路（写成"快递 / 线路"，逗号分隔）', save: '保存', reset: '恢复默认',
      busy: '正在处理，请稍候',
      tabPicker: '拣货员', tabCarrier: '快递投入', people: '人', pickersToday: '今天在拣货的人', withWork: '名下还有待拣或在拣的', doneToday: '今天已完成', visits: '次储位', ran: '跑了', toRun: '还要跑',
      sortTip: '点一下按这一列排序，再点一次反过来', copy: '复制', copied: '已复制', copyFail: '没复制成', assignedLeft: '已分配、还没拣完', notAssigned: '还没分配给人', eachPicker: '每个拣货员', pickerSub: '点列头排序，再点一次反过来 · 点一行看他名下的拣货单（没拣完的和今天已完成的） · 人名可以选中复制', cStart: '开始', cEnd: '结束', cUsed: '耗时', uMin: '分钟', uHr: '小时', soFar: '已 {n}', soFarTip: '还在拣：从开始到现在', doneSec: '今天已完成（{n} 张，最近完成的在前）', cFirst: '开始时间', sinceTip: '今天第一张拣货单的开始时间', sinceNote: '开始时间 = 他今天第一张拣货单的开始时间。', awayHead: '不在现场（空闲超过 {n} 小时）', awayHold: '名下还有没拣的', awayN: '不在现场', awayNote: '空闲超过 {n} 小时的人视为已不在现场，单独列在下面一组，组内自己排序，不和上面的人混排。', cLast: '最后结束', cIdle: '空闲', cScore: '评分', cStdAct: '标准 / 实际分钟', cStd: '标准', whScore: '全仓评分 {n}', scoreTip: '评分 = 已完成拣货单的标准分钟合计 ÷ 实际拣货分钟合计 × 100。100 = 正常速度；灰色 = 完成不足 10 张', stdTip: '这张单按它的 SKU 数、巷道数、订单数、储位层级应该用的分钟数', scoreNote: '评分 = 标准分钟 ÷ 实际拣货分钟 × 100，只算已完成的单。每张单的标准分钟 = 1.8 + 1.9 × SKU 数 + 0.65 × 巷道数 + 0.16 × 订单数，低位储位 +1.5，高位 +0.4（按 GAE 11-28 至 12-05 的 8083 张已完成单算出，那 8 天的平均速度 = 100）。单张超过 60 分钟按 60 算；完成不足 10 张的评分显示为灰色。', idlePk: '拣货中', lastTip: '他今天最后一张完成的拣货单的结束时间', idleTip: '距离他最后一张拣货单结束过去了多久；有单正在拣时不算', idleNote: '空闲 = 距离他最后一张拣货单结束过去了多久，只在他名下没有正在拣的单时计算，休息和吃饭也算在内。', cIdleSum: '空闲合计', cGap: '单前空闲', gapTip: '上一张拣货单结束到这一张开始之间隔了多久', idleSumTip: '今天各张拣货单之间的空闲时间加起来；最后一张结束到现在的那段在“空闲”列，不算在这里', gapNote: '单前空闲 = 上一张拣货单结束到这一张开始之间的时间，满 15 分钟标黄、满 30 分钟标红；空闲合计 = 今天这些间隔的总和，休息和吃饭也算在内，最后一张结束到现在的那段不算（看“空闲”列）。这里只知道本列表里的拣货单，两张单之间做了别的工作也会算成空闲。', other: '其他',
      cClaimed: '今天领取', byCarrier: '按快递分（拣货单）', cDone: '今天已完成', cPicking: '正在拣', cLeft: '后面还有', cVisits: '跑储位次数', cRan: '已跑', cToRun: '还要跑', unassignedRow: '未分配（还没给人）', subtotalRow: '小计（{n} 个拣货员）', totalRow: '合计（小计 + 未分配）',
      visitNote: '跑储位次数：一张拣货单要去几个储位就算几次；不同拣货单去同一个储位，每张各算一次。只去一个储位的拣货单直接算 1 次，其余的逐张读明细，每张只读一次、存在这台电脑上。',
      visitLoading: '正在读取储位明细', visitFail: '有 {n} 张拣货单的储位明细没读到，次数里没算它们', doneNote: '今天已完成 = 今天拣完的拣货单，不管哪天创建（往前看 7 天）。', oldN: '其中 {n} 张是前几天创建的。', oldReading: '正在读取前几天创建的单', oldFail: '前几天创建的单有 {n} 次没读到，“今天已完成”可能偏少；下次读取会再试',
      leftOf: '还没拣完', inWork: '在做', noOne: '没人在做', fewest: '每人名下单量最多的线路', perHead: '每人名下', carrierTitle: '每家快递、每条线路的拣货投入', carrierSub: '"在做的人" = 名下有这条线路待拣或在拣的拣货单',
      cUnassigned: '未分配', cAwait: '待拣', tasksOrders: '张 / 单', cWorkers: '在做的人', cPerHead: '每人名下待拣单量', cWho: '谁在做（名下待拣张数）', more: '另 {n} 人', carrierNote: '未分配的拣货单还没有人，不计入"在做的人"。同一个人可以同时在几条线路上。'
    },
    en: {
      fab: 'Outbound', title: '2C Outbound Assistant', refresh: 'Refresh', close: 'Close', rules: 'Rules', readAt: 'Read at', whTime: 'warehouse time', onDemand: 'read only when opened or refreshed',
      totalP: 'Total', byCarrierP: 'By carrier (tasks)', tabPacker: 'Packers', packersToday: 'Packers today', packingNow: 'packing now', stillPack: 'Still to pack', eachPacker: 'Each packer', packerSub: 'click a column header to sort, click again to reverse · click a row for his pack tasks',
      cPacker: 'Packer', cPacking: 'Packing', cPackTask: 'Pack task', noPacker: 'Not started (no packer yet)', idlePg: 'Packing', lastTipP: 'End time of the pack task he finished last today', idleTipP: 'Time since his last pack task ended; not counted while one of his tasks is in packing', idleNoteP: 'Idle = time since his last pack task ended, counted only while none of his tasks is in packing; breaks and lunch are included.', firstTipP: 'Start time of his first pack task today',
      packNote: 'Start time = start of his first pack task today. Done today = pack tasks finished today, whatever day they were created (up to 7 days back). C / NC is what WMS has on the pack task; nothing is shown when it has none. SKUs come from the matching pick task; "·" = not known yet.',
      justDone: 'Just finished', justDoneTip: 'Finished between two reads; the exact end time shows after the next full read (5 min at most)',
      tooSoon: 'Read {n} s ago; it can be read again in {m} s (this keeps the load on WMS low when many people use it). Showing the data from the last read.', autoEvery: 'auto-refresh every {n} min while this tab is showing', slowNote: 'WMS is answering slowly: slowed down',
      focus: 'Carrier focus', fcNone: 'No focus', fcFirst: '{n} first', holdBar: '{h} is on hold: every {h} pick task is suggested Low and no {h} wave is suggested. When the floor is clear, switch back to "No focus" and apply once more.', rfRest: 'everything else', rfHold: 'all {h} tasks (on hold)',
      whyHold: '{n} on hold', whyGo: 'Not on hold', gHold: 'Hold {h}, lower to', holdLow: '{n} not yet Low', sugHold: '{n} on hold, no waves suggested', onHold: 'on hold', askFocus: 'Carrier focus is on: {f} first, every {h} pick task goes to Low.',
      strat: 'Strategy', stOver: 'Overdue first', stEff: 'Efficiency first', ro1: 'overdue', ro2: 'due today (overdue tomorrow)', ro3: 'not due: at most {n} SKU, or line', dueToday: 'Due today', whyRest: 'not due, not HOT, {n} SKUs',
      mustFirstO: 'Overdue, not yet top', dueLow: 'Due today not yet Urgent', dueVia: '"Due today" = the WMS Outbound deadline option', effOnly: '(Efficiency first only) ',
      dueNone: 'No "Overdue tomorrow" option was found in the WMS Outbound deadline filter, so the "due today" level is empty. Options WMS gave:', dueFail: 'The WMS Outbound deadline options could not be read, so the "due today" level is empty.', dueRead: 'WMS rejected the "due today" filter, so that level is empty; everything else works as usual. WMS said:',
      dueAll: 'WMS returned every picking task as due today (or did not apply the filter), so the mark tells nothing and the "due today" level is left empty. You can check with the Outbound deadline filter of the WMS picking list.',
      fabTip: 'Click to open; drag to move it', vo: 'View only', voNote: 'View-only version: it shows data and does not change priorities or make waves.',
      tabBoard: '2C Dashboard', titleS: '2C Outbound', sortBy: 'Sort by', hiLo: 'High → low', loHi: 'Low → high', taken: 'taken', showMore: 'Show {n} more', showLess: 'Show fewer', ruleTap: '4 levels · tap to see', waveDesk: 'On the phone waves are shown only. Make them on the computer.', allS: 'All', auto: 'Auto-refresh', off: 'Off', pickingNow: 'picking now', tabPrio: 'Pick priority', tabWave: 'Waves', tabLog: 'Log', loading: 'Reading', notRead: 'Nothing read yet. Press Refresh.',
      signIn: 'Not signed in, or the session ended. Sign in to WMS, then press Refresh.', whChanged: 'WMS is now on another warehouse. Everything was read again for it, please check again:', staleReloaded: 'The data was older than 3 minutes, so it was read and calculated again. Check it once more, then press the button again.',
      await: 'Awaiting pick', unassigned: 'Unassigned', tasks: 'tasks', orders: 'orders', pickers: 'pickers', mustFirst: 'Overdue single-SKU, not yet top', singleLow: 'Single-SKU not yet Urgent', hot: 'HOT', overdue: 'Overdue', toChange: 'Suggested changes', restOk: 'others stay as they are',
      curRule: 'Rules', rule1: 'overdue and at most {n} SKU', rule2: 'other tasks with at most {n} SKU', rule3: 'remaining overdue tasks, and line', rule4: 'everything else', editRule: 'Edit rules',
      run: 'Apply to {n} selected tasks', runTrial: 'First trial: submit 1 task only', undo: 'Undo last', lastRun: 'Last time', none: 'none',
      trialPrio: 'First trial: the parameters of the priority call were read from the WMS front-end code and have not succeeded on this computer yet. This time only the first selected task is submitted; batches open once it checks out.',
      trialOk: 'Trial passed: WMS changed the priority as expected. Batches are now open.', trialBad: 'Trial did not pass: after submitting and reading again, the priority is not the expected level. Batches stay closed; please pass this on to the developer.',
      gUp: 'Raise to', gTo: 'Set to', gDown: 'Lower', selAll: 'Select this group', inclDown: 'Include lowering', noChange: 'No change needed', show: 'show', hide: 'hide', nothing: 'No picking task needs a change.',
      cTask: 'Pick task', cWave: 'Wave', cLine: 'Carrier / line', cOrders: 'Orders', cSku: 'SKUs', cDens: 'Orders per SKU', cZone: 'Zone', cLevel: 'Level', cState: 'Status', cPicker: 'Picker', cChange: 'Now → suggested', cWhy: 'Why',
      whySingle: '{n} SKU', whyMulti: '{n} SKUs', whyOther: 'not overdue, not HOT, {n} SKUs',
      ageTopL: 'Very Urgent through', ageTopNone: 'oldest date only', raTop: 'order dates', raNext: 'next date', ageUn: 'Not assigned yet · order dates through {n}', stAge: 'Oldest order first', stAgeS: 'Oldest first', ra1: 'oldest order date', ra2: 'second oldest date', ra3: 'third oldest date', ra4: 'later dates', ageWhy: 'Oldest order', ageTop: 'Oldest date, not yet top', ageRead: 'Order dates read', ageReading: 'reading order dates',
      ageVia: 'Order date = the earliest "Created" time among the orders of the picking task (WMS 2C order list, searched by Pick#). Read once per task and kept on this computer.', ageFail: '{n} tasks: the order date could not be read, level kept; Refresh reads them again.',
      ageBad: 'A Pick# search in the WMS order list returned far more orders than the task holds, so the search was not applied and order dates cannot be read. Every task keeps its level.',
      dlgPrio: 'Confirm priority changes', dlgUndo: 'Confirm undo of the last change', wh: 'Warehouse', total: 'Total', cancel: 'Cancel', submit: 'Submit', submitWave: 'Create wave', ok: 'OK',
      warnPrio: 'This changes WMS right away. Afterwards the tasks are read again and checked; "Undo last" puts them back.', oneTask: 'First trial, only this one task is submitted', excluded: 'AGV and urgent picking tasks are left out',
      resPrio: 'Result', sent: 'Submitted', verified: 'checked OK', mismatch: 'not at the expected level', gone: 'no longer awaiting / unassigned (picking may have started)', failed: 'Submit failed',
      undoNone: 'Nothing to undo.', undoSkip: 'Tasks that are no longer at that level, or already being picked, are skipped.', undone: 'undone',
      poolAll: 'Waiting to be waved (large, single)', poolSame: 'same scope as the Create Wave(L) page', poolOver: 'Of which overdue', mustToday: 'must ship today', wavedToday: 'Waved today', waves: 'waves', pickTasks: 'pick tasks', sugWaves: 'Suggested waves', sugOrder: 'overdue, then due today, then big SKUs',
      poolTitle: 'The pool', poolSub: 'per line; lines split by C / NC take one row each', cPool: 'To wave', perSku: 'per SKU', one: '1 order', sugTitle: 'Suggested waves', sugSub: 'work from the top; one wave at a time', preview: 'Preview and wave',
      qty: 'Products QTY ≥ {n}', skus: 'SKUs', avg: 'avg per SKU', sugNote: 'Scattered orders (under {n} per SKU) are not suggested; the table shows how many there are. Lower the threshold in Rules if needed.', noPool: 'Nothing is waiting to be waved.', noSug: 'No wave to suggest under the current rules.',
      dlgWave: 'Confirm wave', line: 'Line', cond: 'Condition', condBase: 'Large, single · Brand New · no Pack Slip', warnWave: 'The numbers come from the WMS summary call. After submitting, WMS creates the wave and its pick tasks; the result shows here with failures and short SKUs.',
      trialWave: 'This is the first wave made with this tool. The parameters of the wave call were read from the WMS front-end code and have not succeeded on this computer yet. Try the smallest wave first.', trialTick: 'I know this is the first time and still want this wave',
      waveEmpty: 'The WMS summary says there is nothing to wave here; someone may have just waved it. Everything was read again.', waving: 'Submitted, waiting for WMS to build the wave', resWave: 'Wave result', waveNo: 'Wave #', waved: 'Waved', waveFail: 'Failed', lack: 'Short SKUs', waveUnknown: 'Submitted, but no new wave showed up in the history within 30 seconds. Check Wave History before trying again.',
      logEmpty: 'No actions yet.', logOnly: 'kept on this computer only', cTime: 'Time', cOp: 'Action', cWhat: 'What', cRes: 'Result', opPrio: 'Priority', opUndo: 'Undo', opWave: 'Wave', allOk: 'all OK',
      sHot: 'HOT lines (comma separated)', sSingle: 'A task counts as single-SKU up to this many SKUs', sThird: 'Remaining overdue and HOT tasks go before the others (Normal, the others Low). Untick for the reverse', sQty: 'Products QTY thresholds for waves (largest first, comma separated)', sSplit: 'Lines waved separately for C and NC (as "Carrier / Line", comma separated)', save: 'Save', reset: 'Defaults',
      busy: 'Working, please wait',
      tabPicker: 'Pickers', tabCarrier: 'Carrier staffing', people: 'people', pickersToday: 'Pickers today', withWork: 'still have tasks waiting or in progress', doneToday: 'Done today', visits: 'location visits', ran: 'made', toRun: 'still to make',
      sortTip: 'Click to sort by this column, click again to reverse', copy: 'Copy', copied: 'Copied', copyFail: 'Not copied', assignedLeft: 'Assigned, not finished', notAssigned: 'Not assigned to anyone', eachPicker: 'Each picker', pickerSub: 'click a column header to sort, click again to reverse · click a row for his tasks (open and done today) · names can be selected and copied', cStart: 'Start', cEnd: 'End', cUsed: 'Time used', uMin: 'min', uHr: 'h', soFar: '{n} so far', soFarTip: 'Still picking: from start until now', doneSec: 'Done today ({n}, latest first)', cFirst: 'Start time', sinceTip: 'Start time of his first pick task today', sinceNote: 'Start time = start of his first pick task today.', awayHead: 'Not on site (idle over {n} h)', awayHold: 'still holding', awayN: 'not on site', awayNote: 'A picker idle for more than {n} h is taken as no longer on site: he is listed in a group of his own at the bottom, sorted within that group only.', cLast: 'Last finished', cIdle: 'Idle', cScore: 'Score', cStdAct: 'Std / actual min', cStd: 'Std', whScore: 'warehouse score {n}', scoreTip: 'Score = standard minutes of the finished tasks ÷ minutes actually taken × 100. 100 = normal pace; grey = fewer than 10 finished tasks', stdTip: 'Minutes this task should take for its SKUs, aisles, orders and location level', scoreNote: 'Score = standard minutes ÷ actual picking minutes × 100, finished tasks only. Standard minutes of a task = 1.8 + 1.9 × SKUs + 0.65 × aisles + 0.16 × orders, +1.5 at low level, +0.4 at high level (fitted on 8,083 finished GAE tasks of 11-28 to 12-05; the average pace of those days = 100). A task over 60 min counts as 60; a score from fewer than 10 finished tasks is shown in grey.', idlePk: 'Picking', lastTip: 'End time of the pick task he finished last today', idleTip: 'Time since his last pick task ended; not counted while one of his tasks is in picking', idleNote: 'Idle = time since his last pick task ended, counted only while none of his tasks is in picking; breaks and lunch are included.', cIdleSum: 'Total idle', cGap: 'Idle before', gapTip: 'Time from the end of his previous pick task to the start of this one', idleSumTip: 'Idle time between his pick tasks today, added up; the time since his last task ended is in the Idle column, not here', gapNote: 'Idle before = time from the end of his previous pick task to the start of this one, amber from 15 min, red from 30 min; Total idle = the sum of these today, breaks and lunch included, without the time since his last task ended (that is the Idle column). Only the pick tasks in this list are known, so other work done between two tasks counts as idle.', other: 'other',
      cClaimed: 'Taken today', byCarrier: 'By carrier (tasks)', cDone: 'Done today', cPicking: 'Picking', cLeft: 'Still to pick', cVisits: 'Location visits', cRan: 'made', cToRun: 'to make', unassignedRow: 'Unassigned (no picker yet)', subtotalRow: 'Subtotal ({n} pickers)', totalRow: 'Total (subtotal + unassigned)',
      visitNote: 'Location visits: a task counts one visit per location it goes to; two tasks going to the same location count once each. Single-location tasks count 1; for the others the detail is read once per task and kept on this computer.',
      visitLoading: 'Reading pick details', visitFail: 'the locations of {n} tasks could not be read and are not counted', doneNote: 'Done today = tasks finished today, whatever day they were created (up to 7 days back).', oldN: '{n} of them were created on earlier days.', oldReading: 'Reading tasks created on earlier days', oldFail: '{n} reads of tasks created on earlier days failed: “Done today” may be short; it is tried again at the next read',
      leftOf: 'not finished', inWork: 'working', noOne: 'nobody on it', fewest: 'Line with the most orders per picker', perHead: 'per picker', carrierTitle: 'Picking effort per carrier and line', carrierSub: '"Working" = pickers who hold a task of this line that is waiting or in progress',
      cUnassigned: 'Unassigned', cAwait: 'Awaiting', tasksOrders: 'tasks / orders', cWorkers: 'Working', cPerHead: 'Awaiting orders per picker', cWho: 'Who (awaiting tasks held)', more: '{n} more', carrierNote: 'Unassigned tasks have no picker and are not counted under "working". One picker can be on several lines.'
    }
  };

  function readJson(key, dflt) { try { var v = JSON.parse(localStorage.getItem(key) || 'null'); return v == null ? dflt : v; } catch (e) { return dflt; } }
  function writeJson(key, v) { try { localStorage.setItem(key, JSON.stringify(v)); } catch (e) { /* private mode */ } }
  function cleanRules(r) {
    r = r || {};
    function list(v, d) { return Array.isArray(v) && v.length ? v.map(function (x) { return String(x).trim(); }).filter(Boolean) : d.slice(); }
    function num(v, d) { v = +v; return v > 0 ? v : d; }
    var qty = (Array.isArray(r.waveQty) ? r.waveQty : DEFAULT_RULES.waveQty).map(Number).filter(function (n) { return n >= 2; }).sort(function (a, b) { return b - a; });
    return { strategy: r.strategy === 'efficiency' || r.strategy === 'age' ? r.strategy : 'overdue', focus: r.focus === 'UPS' || r.focus === 'FedEx' ? r.focus : '', ageTop: /^\d{4}-\d{2}-\d{2}$/.test(r.ageTop) ? r.ageTop : '', hotLines: list(r.hotLines, DEFAULT_RULES.hotLines), singleSkuMax: Math.round(num(r.singleSkuMax, DEFAULT_RULES.singleSkuMax)), thirdFirst: r.thirdFirst !== false,
      includeDown: r.includeDown !== false, waveQty: qty.length ? qty.filter(function (n, i) { return qty.indexOf(n) === i; }) : DEFAULT_RULES.waveQty.slice(), split: Array.isArray(r.split) ? list(r.split, []) : DEFAULT_RULES.split.slice() };
  }
  /* Phone: a narrow screen. WMS fixes its page width at 1200, so a phone shrinks everything to about a third.
     While the panel is open the page is switched to the device width and the panel uses a phone layout; closing puts the WMS width back.
     localStorage wms2cAssistant.phone = 1 / 0 forces it on or off (for testing). */
  var PHONE = (function () {
    try { var f = localStorage.getItem('wms2cAssistant.phone'); if (f === '1' || f === '0') return f === '1'; } catch (e) { /* private mode */ }
    return Math.min(screen.width, screen.height) <= 500;
  })();
  var TAB_SHORT = { board: 'Dashboard', prio: 'Priority', wave: 'Waves', picker: 'Pickers', packer: 'Packers', carrier: 'Carriers', log: 'Log' };
  var MORE = 6;   // phone: tasks shown per group before "show more"
  var vpSaved = null;
  function phoneViewport(on) {
    if (!PHONE) return;
    var metas = [].slice.call(document.querySelectorAll('meta[name="viewport"]'));
    if (on) {
      if (vpSaved) return;
      if (!metas.length) { var m = document.createElement('meta'); m.setAttribute('name', 'viewport'); m.setAttribute('data-wms2c', '1'); (document.head || document.documentElement).appendChild(m); metas = [m]; }
      vpSaved = metas.map(function (x) { return { el: x, content: x.getAttribute('content') }; });
      metas.forEach(function (x) { x.setAttribute('content', 'width=device-width, initial-scale=1, viewport-fit=cover'); });
    } else if (vpSaved) {
      vpSaved.forEach(function (x) { if (x.el.getAttribute('data-wms2c')) x.el.parentNode && x.el.parentNode.removeChild(x.el); else x.el.setAttribute('content', x.content || ''); });
      vpSaved = null;
    }
  }
  var prefs = readJson(PREF_KEY, {});
  var S = {
    open: false, lang: prefs.lang || (/^zh/i.test(navigator.language || '') ? 'zh' : 'en'), tab: 'board', rules: cleanRules(prefs.rules),
    wh: null, busy: false, loading: false, error: '', notice: '', authLost: false,
    prio: null,          // { at, tasks }
    people: null,        // { at, doneAt, key, tasks, seq } for the picker and carrier tabs
    packs: null,         // { at, doneAt, key, tasks } for the packer tab
    slow: 1,             // back-off factor of the picker / packer reads (see MIN_GAP_MS)
    openPacker: '',
    pgSort: prefs.pgSort && prefs.pgSort.key ? { key: String(prefs.pgSort.key), dir: prefs.pgSort.dir === 1 ? 1 : -1 } : { key: 'doneOrders', dir: -1 },
    visit: null,         // { key, map: taskId -> number of locations, fail, todo, done }
    openPicker: '', openCarrier: {},
    pkSort: prefs.pkSort && prefs.pkSort.key ? { key: String(prefs.pkSort.key), dir: prefs.pkSort.dir === 1 ? 1 : -1 } : { key: 'leftOrders', dir: -1 },
    unsel: {}, collapsed: {}, showRest: false, more: {}, ruleOpen: false,
    wave: null,          // { at, groups, sugs, today, known }
    trial: readJson(TRIAL_KEY, {}), log: readJson(LOG_KEY, []), pending: null, dlg: ''
  };

  function t(k, n) { var s = (TEXT[S.lang] && TEXT[S.lang][k]) || TEXT.en[k] || k; return n == null ? s : s.replace('{n}', n); }
  function colon() { return S.lang === 'zh' ? '：' : ': '; }
  function stop() { return S.lang === 'zh' ? '。' : '.'; }
  function savePrefs() { writeJson(PREF_KEY, { lang: S.lang, rules: S.rules, pkSort: S.pkSort, pgSort: S.pgSort }); }
  function esc(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function fmt(n) { return Number(n || 0).toLocaleString('en-US'); }
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function merge(a, b) { var o = {}; [a, b].forEach(function (x) { Object.keys(x || {}).forEach(function (k) { o[k] = x[k]; }); }); return o; }
  function nowIn(tz, at) {
    try {
      var parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at || new Date());
      var o = {}; parts.forEach(function (p) { o[p.type] = p.value; });
      return { date: o.year + '-' + o.month + '-' + o.day, hour: (+o.hour) % 24, minute: +o.minute };
    } catch (e) {
      var d = at || new Date();
      return { date: d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()), hour: d.getHours(), minute: d.getMinutes() };
    }
  }
  function shiftDate(s, n) { var d = new Date(s + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
  function whClock(at) { var n = nowIn(S.wh ? S.wh.tz : 'America/New_York', new Date(at)); return pad(n.hour) + ':' + pad(n.minute); }
  function carrierColor(name) { return /fedex/i.test(name) ? '#6d28d9' : /ups/i.test(name) ? '#9a6324' : /usps/i.test(name) ? '#2563eb' : '#475467'; }
  function same(a, b) { return String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase(); }

  /* ---------- API ---------- */
  function token() { var m = document.cookie.match(/(?:^|;\s*)lb_token=([^;]+)/); return m ? decodeURIComponent(m[1]) : ''; }
  var NET = { worst: 0 };   // slowest answer of the read in progress, in ms
  function apiRaw(method, url, body) {
    if (VIEW_ONLY && (!url || url === U.adjust || url === U.execute)) return Promise.reject(new Error(t('voNote')));
    var tok = token(), t0 = Date.now();
    if (!tok) { S.authLost = true; return Promise.reject(new Error(t('signIn'))); }
    return fetch(url, {
      method: method, credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: tok, 'Accept-Language': 'en-US' },   // en-US so labels such as "Yes" come back in one language
      body: body ? JSON.stringify(body) : undefined
    }).then(function (r) {
      NET.worst = Math.max(NET.worst, Date.now() - t0);
      if (r.status === 401 || r.status === 403) { S.authLost = true; throw new Error(t('signIn')); }
      return r.json().catch(function () { throw new Error('HTTP ' + r.status); });
    }).then(function (j) {
      if (!j || j.success === false) {
        var msg = (j && (j.errorMsg || j.message)) || 'Request failed';
        if (j && /401|token|login|unauthor/i.test(String(j.errorCode || '') + ' ' + msg)) { S.authLost = true; msg = t('signIn'); }
        var trace = /<traceId:([0-9a-f]+)/i.exec(String(msg));
        throw new Error(String(msg).replace(/<traceId.*$/, '').trim() + (j && j.errorCode ? ' [' + j.errorCode + ']' : '') + (trace ? ' traceId ' + trace[1] : ''));
      }
      return j;
    });
  }
  function api(method, url, body) { return apiRaw(method, url, body).then(function (j) { return j.data; }); }
  function pool(tasks, n) {
    return new Promise(function (resolve, reject) {
      var i = 0, active = 0, done = 0, failed = null;
      function next() {
        if (done === tasks.length) return failed ? reject(failed) : resolve();
        while (active < n && i < tasks.length) {
          active++;
          tasks[i++]().then(null, function (e) { failed = failed || e; }).then(function () { active--; done++; next(); });
        }
      }
      next();
    });
  }
  function loadWh() {
    return api('GET', U.wh).then(function (w) { return { id: String(w.id), code: w.code || w.name || '', tz: w.warehouseTimeZone || w.timezone || 'America/New_York' }; });
  }

  /* ---------- picking tasks and the priority rule ---------- */
  /* C / NC of a picking task, as the WMS list shows it: itemAttributeLabel is "C" or "NC"; the enum behind it is NO_AHS = C, AHS = NC.
     Empty when the task is not split by it. */
  function cncOf(x) {
    var l = String(x.itemAttributeLabel || '').trim().toUpperCase();
    return l === 'C' || l === 'NC' ? l : x.itemAttribute === 'AHS' ? 'NC' : x.itemAttribute === 'NO_AHS' ? 'C' : '';
  }
  function cncChip(x) { return x.cnc ? '<span class="cnc ' + (x.cnc === 'NC' ? 'nc' : 'c') + '" title="C / NC">' + x.cnc + '</span>' : ''; }
  function normTask(x) {
    var cur = String(x.priorityLabel || 'NORMAL').trim();
    return {
      id: String(x.id), code: x.code || '', wave: x.sourceCode || '', status: x.taskStatus, statusLabel: x.taskStatusLabel || x.taskStatus,
      orders: +x.orderNum || 0, skus: +x.itemClassNum || 0, carrier: x.wmsCarrierName || '', line: x.wmsLineName || '', cnc: cncOf(x), zone: x.warehouseAreaCodes || '', level: x.locationTypeLabel || '', lt: /LOW/i.test(x.locationType || x.locationTypeLabel || '') ? 'L' : /HIGH/i.test(x.locationType || x.locationTypeLabel || '') ? 'H' : '', aisles: x.aisleCodes ? String(x.aisleCodes).split(',').length : 0,
      picker: (x.assignee && x.assignee.username) || '', worker: (x.worker && x.worker.username) || '', single: x.category === 'SINGLE_LOCATION', created: x.createTime || codeDay(x.code), start: x.startPickTime || x._startPickTime || '', end: x.endPickTime || x._endPickTime || '',
      over: /^(yes|是|s[ií])$/i.test(String(x.overtimeStrLabel || '').trim()), due: false, cur: RANK[cur] == null ? 'NORMAL' : cur,
      eligible: !x.agvType && (!x.pickTaskType || x.pickTaskType === 'NORMAL')     // WMS itself leaves AGV and urgent picking tasks out of Adjust priority
    };
  }
  /* "Due today" (2026-11-29): a picking task has no such field, but the WMS picking list and wave page share an "Outbound deadline"
     filter (enum OutboundDeadlineEnum) with the options "Overdue" and "Overdue tomorrow". A task that is not overdue and comes back
     under "Overdue tomorrow" has to be finished today. The option's code is not in the WMS page code, so the list is read once
     per page load and the option is found by its name. A failed read is not kept, so it is tried again next time. */
  var DL = null;
  function deadlines() {
    if (DL) return Promise.resolve(DL);
    return api('POST', U.enums + 'OutboundDeadlineEnum', {}).then(function (list) {
      list = (Array.isArray(list) ? list : []).filter(function (o) { return o && o.value != null; });
      function find(re) { return list.filter(function (o) { return re.test(o.value + ' ' + (o.label || '')); })[0]; }
      var due = find(/tomorrow|tmr|明天|明日|ma[ñn]ana/i) || find(/today|今天|今日|\bhoy\b/i);
      DL = { due: due ? String(due.value) : '', label: due ? String(due.label || due.value) : '', all: list.map(function (o) { return String(o.label || o.value); }) };
      return DL;
    }, function (e) { if (S.authLost) throw e; return { due: '', label: '', all: [], failed: true }; });
  }
  /* dueVal: the code of the "Overdue tomorrow" option; when given, the two lists are read once more with that filter to mark the due-today tasks. */
  function fetchTasks(wh, dueVal) {
    var day = nowIn(wh.tz).date;
    var base = { itemSizeType: 'LARGE', pageSize: PAGE_PICK, createStartTime: shiftDate(day, -7) + ' 00:00:00', createEndTime: day + ' 23:59:59', sourceCodeMode: 'exact', clearLocationFlag: null, operateSymbol: '>=' };
    function all(status, extra) {
      var out = [];
      function page(p) {
        return apiRaw('POST', U.pickPage, merge(merge(base, { currentPage: p, pickTaskStatus: status }), extra)).then(function (j) {
          var rows = j.data || [];
          out = out.concat(rows);
          return (out.length < +j.totalCount && rows.length && p < 40) ? page(p + 1) : out;
        });
      }
      return page(1);
    }
    /* The due-today reads are extra: if WMS rejects them the tasks are still shown, only the due marks are missing. */
    var dueErr = '';
    function soft(pr) { return pr.catch(function (e) { if (S.authLost) throw e; dueErr = dueErr || String((e && e.message) || e); return []; }); }
    var reads = [all('OBTAINED'), all('CREATED')];
    if (dueVal) reads.push(soft(all('OBTAINED', { deadline: dueVal })), soft(all('CREATED', { deadline: dueVal })));
    return Promise.all(reads).then(function (r) {
      if (dueErr) r[2] = r[3] = [];
      var due = {}, tasks = r[0].concat(r[1]).map(normTask);
      (r[2] || []).concat(r[3] || []).forEach(function (x) { due[String(x.id)] = 1; });
      /* Every task came back under the filter: either WMS ignored it or everything really is due today. Both ways the mark
         tells nothing, so the level is left empty (the other levels then order the tasks) and the view says so. */
      var dueAll = !!dueVal && tasks.length >= 5 && tasks.every(function (x) { return due[x.id]; });
      tasks.forEach(function (x) { x.due = !dueAll && !x.over && !!due[x.id]; });
      return { tasks: tasks, dueAll: dueAll, dueErr: dueErr };
    });
  }
  /* "Oldest order first": a picking task carries no order date. The WMS 2C order list can be searched by "Wave# / Pick# / Pack# / Review#"
     (aggregatedSearchCode) and every order row has receivingTime, shown there as "Created". The orders of a task do not change, so a task
     is asked once and its earliest time is kept in localStorage; later reads only ask for the tasks that are new.
     Guard: an answer with far more orders than the task holds means WMS did not apply the Pick# search; reading stops and no date is used. */
  function firstOrder(x, day) {
    var base = { pageSize: PAGE_ORDER, aggregatedSearchCode: x.code, createStartTime: shiftDate(day, -60) + ' 00:00:00', createEndTime: day + ' 23:59:59', status: null }, min = '', seen = 0;
    function page(p) {
      return apiRaw('POST', U.orderPage, merge(base, { currentPage: p })).then(function (j) {
        var rows = j.data || [], total = +j.totalCount || rows.length;
        if (total > Math.max(x.orders * 2, x.orders + 20)) { var e = new Error('Pick# search not applied'); e.notApplied = true; throw e; }
        rows.forEach(function (r) { var v = tm(r.receivingTime); if (v && (!min || v.key < min)) min = v.key; });
        seen += rows.length;
        return seen < total && rows.length && p < 20 ? page(p + 1) : min;
      });
    }
    return page(1);
  }
  function loadFirst(wh, tasks) {
    var day = nowIn(wh.tz).date, saved = readJson(FIRST_KEY, null), map = saved && saved.wh === wh.id ? saved.map || {} : {};
    var st = { todo: 0, done: 0, fail: 0, bad: false, dates: [] };
    var need = tasks.filter(function (x) { return x.eligible && x.code && !map[x.id]; });
    st.todo = need.length;
    function prog() { S.prog = t('ageReading') + ' ' + st.done + ' / ' + st.todo; render(); }
    var jobs = need.map(function (x) {
      return function () {
        if (st.bad || S.authLost) return Promise.resolve();
        return firstOrder(x, day).then(function (v) { if (v) map[x.id] = v; else st.fail++; }, function (e) { if (e && e.notApplied) st.bad = true; else st.fail++; }).then(function () {
          st.done++;
          if (st.done % 10 === 0) prog();
        });
      };
    });
    if (need.length) prog();
    return pool(jobs, FIRST_POOL).then(null, function () { /* each job handles its own failure */ }).then(function () {
      S.prog = '';
      if (S.authLost) throw new Error(t('signIn'));
      var keep = {}, seen = {};
      if (!st.bad) tasks.forEach(function (x) {
        if (!map[x.id]) return;
        keep[x.id] = map[x.id]; x.first = tm(map[x.id]);
        if (x.eligible && x.first) seen[x.first.d] = 1;
      });
      if (!st.bad) writeJson(FIRST_KEY, { wh: wh.id, map: keep });      // only the tasks still open are kept
      st.dates = Object.keys(seen).sort();
      return st;
    });
  }
  function density(x) { return x.orders / Math.max(1, x.skus); }
  function isHot(x) { return S.rules.hotLines.some(function (h) { return same(h, x.line); }); }
  /* Two strategies (2026-11-29), chosen with the switch on the priority tab and kept in the rules.
     "Overdue first" (the default), highest first:
       1 overdue, any number of SKUs      -> Very Urgent
       2 due today (overdue tomorrow)     -> Urgent
       3 not due: single-SKU, or HOT line -> Normal
       4 everything else                  -> Low
     "Efficiency first" is the rule of 2026-11-28, highest first:
       1 overdue and single-SKU          -> Very Urgent
       2 the other single-SKU tasks      -> Urgent
       3 remaining overdue, and HOT line -> Normal   (or Low when rules.thirdFirst is off)
       4 everything else                 -> Low      (or Normal when rules.thirdFirst is off)
     "Oldest order first" (2026-12-05): the date of a task is the created time of its oldest order. Highest first:
       1 the oldest order date among the open tasks -> Very Urgent
       2 the second oldest date                     -> Urgent
       3 the third oldest date                      -> Normal
       4 every later date                           -> Low
       A task whose order date could not be read keeps its level.
       rules.ageTop (2026-12-05, "Very Urgent through"): a date chosen by the user; every date up to it shares the top level, and the
       dates after it take Urgent, Normal, Low in order. Empty, or older than the oldest date present: the oldest date only.
     Low Priority is the lowest level in WMS, below Normal. */
  function stratOn() { return S.rules.strategy === 'efficiency' || S.rules.strategy === 'age' ? S.rules.strategy : 'overdue'; }
  /* Carrier focus (2026-11-30): "do UPS first" puts FedEx on hold and the other way round. Used when one carrier's floor is full.
     The carrier on hold: every task -> Low. Everything else keeps the two top levels of the strategy; the rest of it is Normal.
     Carriers that are neither FedEx nor UPS are never on hold. */
  function famOf(name) { return /fedex/i.test(name) ? 'FedEx' : /usps/i.test(name) ? '' : /ups/i.test(name) ? 'UPS' : ''; }
  function focusOn() { return S.rules.focus === 'UPS' || S.rules.focus === 'FedEx' ? S.rules.focus : ''; }
  function heldFam() { var f = focusOn(); return f === 'UPS' ? 'FedEx' : f === 'FedEx' ? 'UPS' : ''; }
  function isHeld(name) { var h = heldFam(); return !!h && famOf(name) === h; }
  function tf(k) { return t(k).replace(/\{f\}/g, focusOn()).replace(/\{h\}/g, heldFam()); }
  function suggest(x) {
    var held = heldFam();
    if (!held) return baseSuggest(x);
    if (famOf(x.carrier) === held) return { to: 'TRIVIAL', why: [['hold', t('whyHold', held)]], hold: true };
    var s = baseSuggest(x);
    return RANK[s.to] >= RANK.URGENT ? s : { to: 'NORMAL', why: [['go', famOf(x.carrier) === focusOn() ? t('fcFirst', focusOn()) : t('whyGo')]] };
  }
  /* d: the order dates present, oldest first; d[0..n] share the top level */
  function ageSteps() {
    var a = S.prio && S.prio.age, d = a && !a.bad ? a.dates : [], top = S.rules.ageTop, n = 0;
    while (top && n < d.length - 1 && d[n + 1] <= top) n++;
    return { d: d, n: n };
  }
  function ageRank(x) { if (!x.first) return -1; var st = ageSteps(), i = st.d.indexOf(x.first.d); return i < 0 ? -1 : Math.max(0, i - st.n); }
  /* Open tasks of the top dates that nobody has taken yet. */
  function ageUn() {
    if (stratOn() !== 'age' || !S.prio) return null;
    var st = ageSteps();
    if (!st.d.length) return null;
    var rows = S.prio.tasks.filter(function (x) { return x.eligible && x.status === 'CREATED' && ageRank(x) === 0; }).sort(byFirst);
    return { rows: rows, title: t('ageUn', st.d[st.n].slice(5)), orders: rows.reduce(function (a, x) { return a + x.orders; }, 0) };
  }
  function byFirst(a, b) { var ka = a.first ? a.first.key : '9', kb = b.first ? b.first.key : '9'; return ka < kb ? -1 : ka > kb ? 1 : 0; }
  function firstText(x) { return t('ageWhy') + ' ' + x.first.d.slice(5) + ' ' + x.first.hm; }
  function baseSuggest(x) {
    var hot = isHot(x), one = x.skus <= S.rules.singleSkuMax, why = [];
    if (stratOn() === 'age') {
      var rk = ageRank(x);
      return rk < 0 ? { to: x.cur, why: [] } : { to: LEVELS[Math.min(rk, 3)], why: [['age', firstText(x)]] };
    }
    if (stratOn() === 'overdue') {
      if (x.over) return { to: 'VERY_URGENT', why: [['over', t('overdue')]] };
      if (x.due) return { to: 'URGENT', why: [['due', t('dueToday')]] };
      if (one || hot) return { to: 'NORMAL', why: (hot ? [['hot', t('hot')]] : []).concat([one ? ['dense', t('whySingle', x.skus)] : ['thin', t('whyMulti', x.skus)]]) };
      return { to: 'TRIVIAL', why: [['thin', t('whyRest', x.skus)]] };
    }
    if (x.over) why.push(['over', t('overdue')]);
    if (hot) why.push(['hot', t('hot')]);
    if (one && x.over) return { to: 'VERY_URGENT', why: [['over', t('overdue')], ['dense', t('whySingle', x.skus)]] };
    if (one) return { to: 'URGENT', why: (hot ? [['hot', t('hot')]] : []).concat([['dense', t('whySingle', x.skus)]]) };
    if (x.over || hot) return { to: S.rules.thirdFirst ? 'NORMAL' : 'TRIVIAL', why: why.concat([['thin', t('whyMulti', x.skus)]]) };
    return { to: S.rules.thirdFirst ? 'TRIVIAL' : 'NORMAL', why: [['thin', t('whyOther', x.skus)]] };
  }
  /* Every eligible task whose level differs from the rule, with its direction. */
  function changes() {
    if (!S.prio) return [];
    return S.prio.tasks.filter(function (x) { return x.eligible; }).map(function (x) {
      var s = suggest(x);
      return { task: x, to: s.to, why: s.why, hold: !!s.hold, dir: RANK[s.to] > RANK[x.cur] ? 'up' : RANK[s.to] < RANK[x.cur] ? 'down' : '' };
    }).filter(function (c) { return c.dir; }).sort(function (a, b) {
      return (stratOn() === 'age' && byFirst(a.task, b.task)) || (b.task.over - a.task.over) || (b.task.due - a.task.due) || (a.task.skus - b.task.skus) || (b.task.orders - a.task.orders);
    });
  }
  function isSel(c) { return !S.unsel[c.task.id] && (c.dir !== 'down' || c.hold || S.rules.includeDown); }
  function groupsOf(list) {
    var g = [];
    LEVELS.forEach(function (lv, i) {
      var rows = list.filter(function (c) { return c.dir === 'up' && c.to === lv; });
      if (rows.length) g.push({ key: 'up-' + lv, title: (i === 0 ? t('gUp') : t('gTo')) + ' ' + LNAME[lv], rows: rows });
    });
    var hold = list.filter(function (c) { return c.dir === 'down' && c.hold; });
    if (hold.length) g.push({ key: 'hold', title: tf('gHold') + ' ' + LNAME.TRIVIAL, rows: hold });
    var down = list.filter(function (c) { return c.dir === 'down' && !c.hold; });
    if (down.length) g.push({ key: 'down', title: t('gDown'), rows: down, down: true });
    return g;
  }

  function loadPrio() {
    return loadWh().then(function (wh) {
      whSeen(wh);
      /* the due-today reads are only made for the strategy that uses them */
      return (stratOn() === 'overdue' ? deadlines() : Promise.resolve(null)).then(function (dl) {
        return fetchTasks(wh, dl && dl.due).then(function (r) {
          /* the order dates are only read for the strategy that uses them */
          return (stratOn() === 'age' ? loadFirst(wh, r.tasks) : Promise.resolve(null)).then(function (age) {
            S.prio = { at: Date.now(), tasks: r.tasks, dl: dl, dueAll: r.dueAll, dueErr: r.dueErr, age: age };
          });
        });
      });
    });
  }
  function whSeen(wh) {
    if (S.wh && S.wh.id !== wh.id) { S.prio = null; S.wave = null; S.people = null; S.packs = null; S.packKeys = null; S.unsel = {}; S.notice = t('whChanged') + ' ' + wh.code; }
    S.wh = wh;
  }

  /* ---------- the pool waiting to be waved ---------- */
  function condOf(g, extra) {
    var c = { wmsCarrierId: g.carrierId, lineId: g.lineId, inventoryStatus: 'GENUINE', itemSizeType: 'LARGE', itemNumberType: 'SINGLE', operatorItemNum: 1, packSlipFlag: 'NO' };
    if (g.attr) c.itemAttribute = g.attr;
    return merge(c, extra);
  }
  /* One group per top-level line of each carrier; lines named in the "split" rule become two groups, C and NC. */
  function buildGroups(carriers) {
    var out = [];
    carriers.forEach(function (c) {
      var lines = (c.tree || []).filter(function (n) { return String(n.id) !== '0'; });
      if (!lines.length) lines = [{ id: '0', name: 'All' }];
      lines.forEach(function (n) {
        var base = { carrierId: String(c.id), carrierName: c.name, lineId: String(n.id), lineName: n.name, color: carrierColor(c.name), cnt: { q: {} }, sku: { q: {} } };
        var label = c.name + ' / ' + n.name;
        if (S.rules.split.some(function (s) { return same(s.replace(/\s*\/\s*/, ' / '), label); })) {
          out.push(merge(base, { key: c.id + '|' + n.id + '|C', label: label + ' · C', attr: 'NO_AHS', cnt: { q: {} }, sku: { q: {} } }));
          out.push(merge(base, { key: c.id + '|' + n.id + '|NC', label: label + ' · NC', attr: 'AHS', cnt: { q: {} }, sku: { q: {} } }));
        } else out.push(merge(base, { key: c.id + '|' + n.id, label: label, attr: null }));
      });
    });
    return out;
  }
  function loadWave() {
    return loadWh().then(function (wh) {
      whSeen(wh);
      var day = nowIn(wh.tz).date, ths = S.rules.waveQty, groups = [], today = { n: 0, orders: 0, tasks: 0, more: false }, known = {}, dl = null, dueErr = '';
      return deadlines().then(function (d) { dl = d; return api('GET', U.carriers); }).then(function (list) {
        list = list || [];
        return pool(list.map(function (c) { return function () { return api('GET', U.tree + encodeURIComponent(c.id)).then(function (tree) { c.tree = tree || []; }); }; }), POOL).then(function () { return list; });
      }).then(function (list) {
        groups = buildGroups(list);
        var tasks = [];
        function soft(e) { if (S.authLost) throw e; dueErr = dueErr || String((e && e.message) || e); }   // a due-today read that WMS rejects: leave that step out, keep the rest
        function count(g, extra, set, opt) { tasks.push(function () { var pr = api('POST', U.count, merge({ currentPage: 1, pageSize: 200 }, condOf(g, extra))).then(function (v) { set(+v || 0); }); return opt ? pr.catch(soft) : pr; }); }
        groups.forEach(function (g) {
          count(g, {}, function (v) { g.cnt.all = v; });
          count(g, { outboundDeadline: 'OVERDUE' }, function (v) { g.cnt.over = v; });
          if (dl.due) count(g, { outboundDeadline: dl.due }, function (v) { g.cnt.due = v; }, true);
          ths.forEach(function (th) { count(g, { itemNum: th }, function (v) { g.cnt.q[th] = v; }); });
          if (ths.indexOf(2) < 0) count(g, { itemNum: 2 }, function (v) { g.cnt.ge2 = v; });
        });
        tasks.push(function () {
          return api('POST', U.waveHist, { currentPage: 1, pageSize: 50, itemSizeType: 'LARGE' }).then(function (rows) {
            rows = rows || [];
            rows.forEach(function (r) { known[r.code] = 1; });
            var mine = rows.filter(function (r) { return String(r.createTime || '').slice(0, 10) === day; });
            today = { n: mine.length, orders: mine.reduce(function (a, r) { return a + (+r.outboundOrderNum || 0); }, 0), tasks: mine.reduce(function (a, r) { return a + (+r.pickTaskNum || 0); }, 0), more: mine.length === rows.length && rows.length >= 50 };
          });
        });
        return pool(tasks, POOL);
      }).then(function () {
        /* Suggested waves: overdue first, then due today, then each Products QTY threshold, biggest first within each step. */
        var sugs = [];
        groups.forEach(function (g) { if (g.cnt.ge2 == null) g.cnt.ge2 = g.cnt.q[2] || 0; if (g.cnt.over > 0) sugs.push({ g: g, kind: 'over', extra: { outboundDeadline: 'OVERDUE' }, orders: g.cnt.over, step: 0 });
          if (g.cnt.due > 0 && !dueErr) sugs.push({ g: g, kind: 'due', extra: { outboundDeadline: dl.due }, orders: g.cnt.due, step: 1 }); });
        ths.forEach(function (th, i) { groups.forEach(function (g) { if (g.cnt.q[th] > 0) sugs.push({ g: g, kind: 'qty', th: th, extra: { itemNum: th }, orders: g.cnt.q[th], step: i + 2 }); }); });
        sugs.sort(function (a, b) { return (a.step - b.step) || (b.orders - a.orders); });
        return pool(sugs.map(function (s) {
          return function () {
            var pr = apiRaw('POST', U.poolPage, merge({ currentPage: 1, pageSize: 1 }, condOf(s.g, s.extra))).then(function (j) { s.skus = +j.totalCount || 0; });
            return s.kind === 'due' ? pr.catch(function (e) { if (S.authLost) throw e; dueErr = dueErr || String((e && e.message) || e); }) : pr;
          };
        }), POOL).then(function () {
          if (dueErr) sugs = sugs.filter(function (s) { return s.kind !== 'due'; });
          S.wave = { at: Date.now(), groups: groups, sugs: sugs, today: today, known: known, dl: dl, dueErr: dueErr };
        });
      });
    });
  }

  /* ---------- pickers and carriers: who holds what, what is done, how many locations ---------- */
  function tabData(tab) { return tab === 'board' ? true : tab === 'wave' ? S.wave : tab === 'prio' ? S.prio : tab === 'log' ? true : tab === 'packer' ? S.packs : S.people; }
  function isLive(tab) { return tab === 'picker' || tab === 'packer' || tab === 'carrier'; }
  function readNote() { return isLive(S.tab) ? t('autoEvery', Math.round(AUTO_MS * S.slow / 60000)) + (S.slow > 1 ? ' · ' + t('slowNote') : '') : t('onDemand'); }
  function fetchByStatus(base, status) {
    var out = [];
    function page(p) {
      return apiRaw('POST', U.pickPage, merge(base, { currentPage: p, pickTaskStatus: status })).then(function (j) {
        var rows = j.data || [];
        out = out.concat(rows);
        return (out.length < +j.totalCount && rows.length && p < 40) ? page(p + 1) : out;
      });
    }
    return page(1);
  }
  function kindOf(x) {
    x.kind = x.status === 'CREATED' ? 'un' : x.status === 'OBTAINED' ? 'aw' : x.status === 'PICKING' ? 'pk' : 'dn';
    x.who = x.kind === 'un' ? '' : x.kind === 'aw' ? x.picker : (x.worker || x.picker);
    return x;
  }
  /* Between two full reads of the finished list: a task somebody had at the last read, which is no longer open and is not in
     the finished list we hold, was finished (or voided) in between. It is shown as done, without an end time (guess: true),
     until the next full read replaces it with the real row. */
  function goneSince(prev, openNow, done) {
    var seen = {}, out = [];
    openNow.forEach(function (x) { seen[x.id] = 1; }); done.forEach(function (x) { seen[x.id] = 1; });
    prev.forEach(function (x) {
      if (seen[x.id] || !x.who || x.kind === 'un') return;
      seen[x.id] = 1; out.push(merge(x, { kind: 'dn', guess: true, end: '', goneAt: x.goneAt || Date.now() }));
    });
    return out;
  }
  function stLabel(x) { return x.guess ? t('justDone') : x.statusLabel; }
  /* Finished today, created on an earlier day (v1.11.1, 2026-12-05). The WMS lists filter by creation date only, so reading
     "created today" misses a task that was created on an earlier day and finished today; with a backlog being picked, a picker
     who only worked on old tasks was not listed at all. Finished tasks created on each of the OLD_DAYS days before today are
     therefore read per creation day, and the ones finished today are kept in localStorage for the day. To keep the load low, a
     day is read again only when its number of finished tasks changed (one request for one row tells), and that number is asked
     only for the creation days of tasks that left the open list since the last look (nothing left: nothing asked). A day first
     noticed at a finished-read is asked again at the next one, in case the task was only between two status lists. The first
     two finished-reads after a page load ask every day.
     First look at a day (nothing kept yet): yesterday and the days that still have open tasks are read in full; for an older
     day without open tasks only the number is kept and nothing counted (v1.11.2: at GAE seven days are about 8,000 finished
     tasks, and the open tasks were all from yesterday and today). Such a day is read once something created on it is seen
     leaving the open list. */
  var OLD_KEY = 'wms2cAssistant.doneOld', OLD_DAYS = 7, OLD = null;
  /* The creation day as the task code carries it (PK-2C-143-261204-3509, OP-143-261204-1315 -> 2026-12-04, warehouse date):
     the picking task row has no creation time. Checked on real rows 2026-12-05: every code matched the creation-date filter. */
  function codeDay(code) { var m = /-(\d{2})(\d{2})(\d{2})-\d+$/.exec(String(code || '')); return m ? '20' + m[1] + '-' + m[2] + '-' + m[3] + ' 00:00:00' : ''; }
  /* Creation days of the tasks in a list; null when one has no usable creation day. */
  function daysOf(list) {
    var o = {}, ok = true;
    list.forEach(function (x) { var c = tm(x.created); if (c) o[c.d] = 1; else ok = false; });
    return ok ? o : null;
  }
  /* Creation days of the tasks that were open in `before` and are not in `now`; null when one of them has no usable creation
     time (then every day is asked). */
  function goneDaysOf(before, now) {
    var here = {}, o = {}, ok = true;
    now.forEach(function (x) { here[x.id] = 1; });
    before.forEach(function (x) { if (x.kind === 'dn' || here[x.id]) return; var c = tm(x.created); if (c) o[c.d] = 1; else ok = false; });
    return ok ? o : null;
  }
  function joinDays(a, b) { return a && b ? merge(a, b) : null; }
  /* io: range(day) -> the filter for one creation day, count(range, status) -> rows there are (-1 = not told),
     read(range, status) -> all rows, norm(row). Resolves to { rows: finished today, fail: reads that failed }. */
  function doneEarlier(kind, wh, day, statuses, io, ask, openDays) {
    if (!OLD) OLD = readJson(OLD_KEY, {});
    var key = wh.id + '|' + day, c = OLD[kind] && OLD[kind].key === key && OLD[kind].v === 2 ? OLD[kind] : (OLD[kind] = { key: key, v: 2, days: {} });   // v 2: rows carry aisles and level (v1.12.0)
    var st = { todo: 0, done: 0, fail: 0 }, jobs = [], dirty = false, days = [];
    function endsToday(x) { var e = tm(x.end); return !!e && e.d === day; }
    for (var i = 1; i <= OLD_DAYS; i++) days.push(shiftDate(day, -i));
    days.forEach(function (d) {
      var have = c.days[d] || (c.days[d] = {}), range = io.range(d);
      statuses.forEach(function (sk) {
        if (have[sk] && ask && !ask[d]) return;       // nothing created that day left the open list since the last look
        jobs.push(function () {
          if (S.authLost) return Promise.resolve();
          var first = !have[sk], light = first && d !== days[0] && !!openDays && !openDays[d];   // an older day with nothing open: number only
          return (first && !light ? Promise.resolve(-1) : io.count(range, sk)).then(function (n) {   // to be read anyway: no need to ask the number
            if (!first && n >= 0 && have[sk].n === n) return null;
            if (n === 0 || (light && n > 0)) { have[sk] = { n: n, rows: [] }; dirty = true; return null; }
            return io.read(range, sk).then(function (rows) { have[sk] = { n: n >= 0 ? n : rows.length, rows: rows.map(io.norm).filter(endsToday) }; dirty = true; });
          }).then(null, function () { st.fail++; }).then(function () { st.done++; S.prog = t('oldReading') + ' ' + st.done + ' / ' + st.todo; render(); });
        });
      });
    });
    st.todo = jobs.length;
    return pool(jobs, POOL).then(null, function () { /* each job handles its own failure */ }).then(function () {
      S.prog = '';
      if (S.authLost) throw new Error(t('signIn'));
      if (dirty) writeJson(OLD_KEY, OLD);
      var out = [];
      days.forEach(function (d) { statuses.forEach(function (sk) { if (c.days[d][sk]) out = out.concat(c.days[d][sk].rows); }); });
      return { rows: out, fail: st.fail };
    });
  }
  /* Today's finished rows plus the earlier-created ones, without doubles. */
  function withEarlier(done, o) {
    var have = {};
    done.forEach(function (x) { have[x.id] = 1; });
    return done.concat(o.rows.filter(function (x) { return !have[x.id]; }));
  }
  function doneNote(d) { return esc(t('doneNote') + (d && d.old && d.old.n ? ' ' + t('oldN', d.old.n) : '')); }
  function oldWarn(d) { return d && d.old && d.old.fail ? '<div class="msg warnbox">' + esc(t('oldFail', d.old.fail)) + '</div>' : ''; }
  /* Open tasks (unassigned, awaiting, picking) from the last 7 days as on the page; finished ones: those created today, plus
     those created on the 7 days before and finished today (see doneEarlier; until v1.11.0 only the ones created today).
     The open ones are read every time; the finished ones at most every DONE_EVERY_MS (see goneSince). */
  function loadPeople(noVisits) {
    return loadWh().then(function (wh) {
      whSeen(wh);
      var day = nowIn(wh.tz).date, common = { itemSizeType: 'LARGE', pageSize: PAGE_PICK, createEndTime: day + ' 23:59:59', sourceCodeMode: 'exact', clearLocationFlag: null, operateSymbol: '>=' };
      var open = merge(common, { createStartTime: shiftDate(day, -7) + ' 00:00:00' }), today = merge(common, { createStartTime: day + ' 00:00:00' });
      var key = wh.id + '|' + day, prev = S.people && S.people.key === key ? S.people : null, full = !prev || Date.now() - prev.doneAt >= DONE_EVERY_MS * S.slow;
      var reads = [fetchByStatus(open, 'CREATED'), fetchByStatus(open, 'OBTAINED'), fetchByStatus(open, 'PICKING')];
      if (full) reads.push(fetchByStatus(today, 'COMPLETED'), fetchByStatus(today, 'ABNORMAL_COMPLETED'));
      return Promise.all(reads).then(function (r) {
        var openNow = [].concat(r[0], r[1], r[2]).map(normTask).map(kindOf), od = prev ? goneDaysOf(prev.tasks, openNow) : null, seen = prev ? joinDays(prev.goneDays, od) : null;
        if (!full) return { openNow: openNow, done: prev.tasks.filter(function (x) { return x.kind === 'dn' && !x.guess; }), old: prev.old, goneDays: seen };
        var done = [].concat(r[3], r[4]).map(normTask).map(kindOf);
        return doneEarlier('pick', wh, day, ['COMPLETED', 'ABNORMAL_COMPLETED'], {
          range: function (d) { return merge(common, { createStartTime: d + ' 00:00:00', createEndTime: d + ' 23:59:59' }); },
          count: function (rg, sk) { return apiRaw('POST', U.pickPage, merge(rg, { currentPage: 1, pageSize: 1, pickTaskStatus: sk })).then(function (j) { return j.totalCount != null && isFinite(+j.totalCount) ? +j.totalCount : -1; }); },
          read: fetchByStatus, norm: function (x) { return kindOf(normTask(x)); }
        }, seen, daysOf(openNow)).then(function (o) { return { openNow: openNow, done: withEarlier(done, o), old: { n: o.rows.length, fail: o.fail }, goneDays: o.fail ? seen : od }; });
      }).then(function (d) {
        var gone = full ? [] : goneSince(prev.tasks, d.openNow, d.done);
        S.people = { at: Date.now(), doneAt: full ? Date.now() : prev.doneAt, key: key, tasks: d.openNow.concat(d.done, gone), seq: (S.people ? S.people.seq : 0) + 1, noVisits: !!noVisits, old: d.old, goneDays: d.goneDays };
        if (!noVisits) loadVisits(wh, day);
      });
    });
  }
  /* Pack tasks of Large single parcels: the list behind the WMS pack page. Row fields, taken from that page's own code:
     code, status (CREATE / START / FINISH / EXCEPTION), statusLabel, taskSourceCode, wmsCarrierName, wmsLineName,
     waveConditionInfo.itemAttributeLabel (C / NC), orderNum, worker.username (the packer), createTime, startTime, endTime.
     The row has no SKU count: it is taken from the picking task the pack task was made from, when that task is known here. */
  function packRows(j) { var d = j && j.data; return Array.isArray(d) ? d : (d && (d.records || d.list || d.rows || d.data)) || []; }
  function packTotal(j) {
    var d = j && j.data, n = j && j.totalCount != null ? j.totalCount : j && j.total != null ? j.total : d && !Array.isArray(d) ? (d.total != null ? d.total : d.totalCount) : null;
    return n == null ? -1 : +n;
  }
  function fetchPacks(range, status) {
    var out = [];
    function page(p) {
      return apiRaw('POST', U.packPage, merge(range, { pagination: { currentPage: p, pageSize: PAGE_PICK }, taskStatus: status })).then(function (j) {
        var rows = packRows(j), total = packTotal(j);
        out = out.concat(rows);
        return rows.length && p < 40 && (total < 0 ? rows.length >= PAGE_PICK : out.length < total) ? page(p + 1) : out;
      });
    }
    return page(1);
  }
  var PACK_DONE = /FINISH|COMPLETE|EXCEPTION|ABNORMAL/i;
  /* The status names, asked once: the count call lists them. If it cannot be read, the names in the page's code are used. */
  function packStatuses(range) {
    return api('POST', U.packCount, merge(range, { pagination: { currentPage: 1, pageSize: 10 } })).then(function (list) {
      var open = [], done = [];
      (Array.isArray(list) ? list : []).forEach(function (o) {
        var k = String(o.key != null ? o.key : o.status != null ? o.status : o.code != null ? o.code : '');
        if (k && !/^all$/i.test(k)) (PACK_DONE.test(k) ? done : open).push(k);
      });
      return open.length && done.length ? { open: open, done: done } : null;
    }, function () { return null; });
  }
  function normPack(x) {
    var st = String(x.status || x.taskStatus || '').toUpperCase(), who = (x.worker && x.worker.username) || '';
    return {
      id: String(x.id), code: x.code || '', src: x.taskSourceCode || '', status: st, statusLabel: x.statusLabel || st, orders: +x.orderNum || 0, skus: +x.itemClassNum || 0,
      carrier: x.wmsCarrierName || '', line: x.wmsLineName || '', cnc: cncOf(x.waveConditionInfo || x), who: who, created: x.createTime || codeDay(x.code), start: x.startTime || '', end: x.endTime || '', cur: 'NORMAL',
      kind: PACK_DONE.test(st) ? 'dn' : /START|PACKING|PROCESS/.test(st) ? 'pk' : who ? 'aw' : 'un'
    };
  }
  /* Same pattern as loadPeople: not-finished pack tasks of the last 7 days every time; finished ones (created today, plus
     created on the 7 days before and finished today) at most every DONE_EVERY_MS. */
  function loadPacks() {
    return loadWh().then(function (wh) {
      whSeen(wh);
      var day = nowIn(wh.tz).date, key = wh.id + '|' + day, nOpen = 0, doneKeys = [];
      var open = { startCreateTime: shiftDate(day, -7) + ' 00:00:00', endCreateTime: day + ' 23:59:59' }, today = { startCreateTime: day + ' 00:00:00', endCreateTime: day + ' 23:59:59' };
      var prev = S.packs && S.packs.key === key ? S.packs : null, full = !prev || Date.now() - prev.doneAt >= DONE_EVERY_MS * S.slow;
      return (S.packKeys ? Promise.resolve(S.packKeys) : packStatuses(open)).then(function (keys) {
        if (keys) S.packKeys = keys; else keys = { open: ['CREATE', 'START'], done: ['FINISH', 'EXCEPTION'] };
        var jobs = keys.open.map(function (k) { return fetchPacks(open, k); });
        nOpen = jobs.length; doneKeys = keys.done;
        if (full) keys.done.forEach(function (k) { jobs.push(fetchPacks(today, k)); });
        return Promise.all(jobs);
      }).then(function (r) {
        function flat(a) { return [].concat.apply([], a); }
        var openNow = flat(r.slice(0, nOpen)).map(normPack).filter(function (x) { return x.kind !== 'dn'; }), od = prev ? goneDaysOf(prev.tasks, openNow) : null, seen = prev ? joinDays(prev.goneDays, od) : null;
        if (!full) return { openNow: openNow, done: prev.tasks.filter(function (x) { return x.kind === 'dn' && !x.guess; }), old: prev.old, goneDays: seen };
        var done = flat(r.slice(nOpen)).map(normPack);
        return doneEarlier('pack', wh, day, doneKeys, {
          range: function (d) { return { startCreateTime: d + ' 00:00:00', endCreateTime: d + ' 23:59:59' }; },
          count: function (rg, sk) { return apiRaw('POST', U.packPage, merge(rg, { pagination: { currentPage: 1, pageSize: 1 }, taskStatus: sk })).then(packTotal); },
          read: fetchPacks, norm: normPack
        }, seen, daysOf(openNow)).then(function (o) { return { openNow: openNow, done: withEarlier(done, o), old: { n: o.rows.length, fail: o.fail }, goneDays: o.fail ? seen : od }; });
      }).then(function (d) {
        var gone = full ? [] : goneSince(prev.tasks, d.openNow, d.done);
        S.packs = { at: Date.now(), doneAt: full ? Date.now() : prev.doneAt, key: key, tasks: d.openNow.concat(d.done, gone), old: d.old, goneDays: d.goneDays };
        /* SKU counts come from the picking tasks. Read them (without the location details) when some are missing and the
           picking tasks held here are old; if the source numbers turn out not to be picking task codes, stop asking. */
        var have = {}, tasks = S.packs.tasks;
        if (S.people && S.people.key === key) S.people.tasks.forEach(function (x) { have[x.code] = 1; });
        var miss = tasks.some(function (x) { return !x.skus && x.src && !have[x.src]; });
        if (!miss || S.noSkuJoin || (S.people && S.people.key === key && Date.now() - S.people.at < DONE_EVERY_MS * S.slow)) return null;
        return loadPeople(true).then(function () {
          var hit = {}; S.people.tasks.forEach(function (x) { hit[x.code] = 1; });
          if (!tasks.some(function (x) { return hit[x.src]; })) S.noSkuJoin = true;
        }, function () { /* SKU counts stay unknown */ });
      });
    });
  }
  /* Location visits per task. Single-location tasks are 1. The others need the pick detail: read once per task, kept in
     localStorage for the day, so opening the tab again only asks for tasks that are new. Runs after the tab is shown. */
  function loadVisits(wh, day) {
    var key = wh.id + '|' + day, saved = readJson(VISIT_KEY, null), seq = S.people.seq;
    if (!S.visit || S.visit.key !== key) S.visit = { key: key, map: saved && saved.key === key ? saved.map || {} : {}, fail: 0, todo: 0, done: 0 };
    var v = S.visit, need = S.people.tasks.filter(function (x) { return !x.single && v.map[x.id] == null; });
    v.todo = need.length; v.done = 0; v.fail = 0;
    if (!need.length) return;
    var jobs = need.map(function (x) {
      return function () {
        if (!S.people || S.people.seq !== seq) return Promise.resolve();          // a newer read took over
        return api('POST', U.pickDetail, { pickTaskId: x.id }).then(function (rows) {
          var seen = {}, n = 0;
          (rows || []).forEach(function (r) { var c = r && r.location && r.location.code; if (c && !seen[c]) { seen[c] = 1; n++; } });
          if (n) v.map[x.id] = n; else v.fail++;
        }, function () { v.fail++; }).then(function () {
          v.done++;
          if (v.done % 25 === 0 || v.done === v.todo) { writeJson(VISIT_KEY, { key: v.key, map: v.map }); if (S.open && (S.tab === 'picker') && !S.busy && $ov.hidden) render(); }
        });
      };
    });
    pool(jobs, VISIT_POOL).then(null, function () { /* each job handles its own failure */ });
  }
  function visitsOf(x) { return x.single ? 1 : (S.visit && S.visit.map[x.id]) || 0; }
  function carrierKind(name) { return /fedex/i.test(name) ? 0 : /ups/i.test(name) ? 1 : 2; }

  /* ---------- reading, with one place for errors ---------- */
  function refresh(auto) {
    if (SUM_BUSY) return Promise.resolve();
    if (S.tab === 'board') { Board.refresh(); return Promise.resolve(); }
    if (S.busy || S.loading) return Promise.resolve();
    var live = isLive(S.tab), d = live ? tabData(S.tab) : null, age = d ? Date.now() - d.at : 0, failed = false;
    if (live && d && age < MIN_GAP_MS * S.slow) {     // asked again too soon: keep what is shown, say when it can be read again
      if (!auto) { S.notice = t('tooSoon', Math.round(age / 1000)).replace('{m}', Math.ceil((MIN_GAP_MS * S.slow - age) / 1000)); render(); }
      return Promise.resolve();
    }
    S.loading = true; S.error = ''; S.authLost = false; NET.worst = 0; render();
    return (S.tab === 'wave' ? loadWave() : S.tab === 'prio' ? loadPrio() : S.tab === 'packer' ? loadPacks() : loadPeople()).then(null, function (e) { failed = true; S.error = (e && e.message) || String(e); }).then(function () {
      if (live) S.slow = failed || NET.worst > SLOW_MS ? Math.min(SLOW_MAX, S.slow * 2) : 1;
      S.loading = false; render();
    });
  }
  /* Before anything is submitted: same warehouse as when the data was read, and data not older than STALE_MS.
     Otherwise everything is read again and the user is asked to look once more. Resolves true only when it is safe to go on. */
  function precheck(kind) {
    var d = kind === 'wave' ? S.wave : S.prio;
    return loadWh().then(function (wh) {
      if (!S.wh || wh.id !== S.wh.id) { whSeen(wh); return refresh().then(function () { return false; }); }
      if (!d || Date.now() - d.at > STALE_MS) { S.notice = t('staleReloaded'); return refresh().then(function () { return false; }); }
      return true;
    });
  }
  function addLog(entry) {
    entry.t = Date.now(); entry.wh = S.wh ? S.wh.code : ''; entry.whId = S.wh ? S.wh.id : '';
    S.log.unshift(entry);
    if (S.log.length > LOG_KEEP) S.log.length = LOG_KEEP;
    writeJson(LOG_KEY, S.log);
  }
  function fail(e) { S.busy = false; S.error = (e && e.message) || String(e); closeDlg(); render(); }

  /* ---------- priority: confirm, submit, check ---------- */
  function trialPrio() { return !S.trial.prio; }
  function askPrio() {
    if (S.busy || S.loading) return;
    precheck('prio').then(function (ok) {
      if (!ok) return;
      var items = changes().filter(isSel).map(function (c) { return { id: c.task.id, code: c.task.code, from: c.task.cur, to: c.to }; });
      if (!items.length) return;
      if (trialPrio()) items = items.slice(0, 1);
      S.pending = { type: 'prio', items: items };
      openDlg(prioDlg(t('dlgPrio') + (heldFam() ? ' · ' + tf('askFocus') : ''), items, trialPrio()));
    }).then(null, fail);
  }
  function askUndo() {
    if (S.busy || S.loading) return;
    var last = S.log.filter(function (e) { return e.type === 'prio' && !e.undone && e.res && e.res.ok > 0 && S.wh && e.whId === S.wh.id; })[0];
    if (!last) { S.notice = t('undoNone'); render(); return; }
    S.loading = true; render();
    loadPrio().then(function () {
      S.loading = false;
      var byId = {};
      S.prio.tasks.forEach(function (x) { byId[x.id] = x; });
      var items = last.items.filter(function (it) { return byId[it.id] && byId[it.id].cur === it.to && it.from !== it.to; }).map(function (it) { return { id: it.id, code: it.code, from: it.to, to: it.from }; });
      if (!items.length) { S.notice = t('undoNone'); render(); return; }
      S.pending = { type: 'undo', items: items, entry: last.t };
      render(); openDlg(prioDlg(t('dlgUndo'), items, false, t('undoSkip')));
    }).then(null, function (e) { S.loading = false; fail(e); });
  }
  function prioDlg(title, items, trial, extra) {
    var by = {}, rows = '';
    items.forEach(function (it) { by[it.to] = (by[it.to] || 0) + 1; });
    LEVELS.forEach(function (lv) { if (by[lv]) rows += '<dt>→ ' + chip(lv) + '</dt><dd>' + by[lv] + ' ' + esc(t('tasks')) + '</dd>'; });
    return '<h3>' + esc(title) + '</h3><dl><dt>' + esc(t('wh')) + '</dt><dd>' + esc(S.wh.code) + '</dd>' + rows + '<dt>' + esc(t('total')) + '</dt><dd>' + items.length + ' ' + esc(t('tasks')) + '</dd></dl>' +
      (trial ? '<div class="warn">' + esc(t('oneTask')) + colon() + '<b>' + esc(items[0].code) + '</b> ' + chip(items[0].from) + ' → ' + chip(items[0].to) + '</div>' : '') +
      '<div class="warn">' + esc(t('warnPrio')) + (extra ? ' ' + esc(extra) : '') + ' ' + esc(t('excluded')) + stop() + '</div>' +
      '<div class="ft"><button class="btn" data-act="dlg-close">' + esc(t('cancel')) + '</button><button class="btn pri" data-act="prio-go">' + esc(t('submit')) + '</button></div>';
  }
  function goPrio() {
    var p = S.pending;
    if (!p || S.busy || (p.type !== 'prio' && p.type !== 'undo')) return;
    S.pending = null; S.busy = true; closeDlg(); render();
    var wasTrial = p.type === 'prio' && trialPrio(), err = '', sent = 0;
    loadWh().then(function (wh) {
      if (wh.id !== S.wh.id) { whSeen(wh); throw new Error(t('whChanged') + ' ' + wh.code); }
      var calls = [];
      LEVELS.forEach(function (lv) {
        var ids = p.items.filter(function (it) { return it.to === lv; }).map(function (it) { return it.id; });
        for (var i = 0; i < ids.length; i += CHUNK) calls.push({ pickIdList: ids.slice(i, i + CHUNK), priority: SEND[lv] });
      });
      /* one call after another; the first failure stops the rest */
      return calls.reduce(function (chain, body) {
        return chain.then(function () { return err ? null : api('POST', U.adjust, body).then(function () { sent += body.pickIdList.length; }, function (e) { err = (e && e.message) || String(e); }); });
      }, Promise.resolve());
    }).then(function () { return loadPrio(); }).then(function () {
      var byId = {}, res = { ok: 0, mismatch: 0, gone: 0 };
      S.prio.tasks.forEach(function (x) { byId[x.id] = x; });
      p.items.forEach(function (it) { var x = byId[it.id]; if (!x) res.gone++; else if (x.cur === it.to) res.ok++; else res.mismatch++; });
      if (wasTrial) { if (!err && res.ok === 1) { S.trial.prio = true; writeJson(TRIAL_KEY, S.trial); S.notice = t('trialOk'); } else if (!err) S.notice = t('trialBad'); }
      if (p.type === 'undo') S.log.forEach(function (e) { if (e.t === p.entry) e.undone = true; });
      addLog({ type: p.type, items: p.items, sent: sent, res: res, err: err });
      S.busy = false;
      render();
      openDlg('<h3>' + esc(t('resPrio')) + '</h3><dl><dt>' + esc(t('sent')) + '</dt><dd>' + sent + ' / ' + p.items.length + '</dd><dt>' + esc(t('verified')) + '</dt><dd>' + res.ok + '</dd>' +
        (res.mismatch ? '<dt>' + esc(t('mismatch')) + '</dt><dd class="bad">' + res.mismatch + '</dd>' : '') + (res.gone ? '<dt>' + esc(t('gone')) + '</dt><dd>' + res.gone + '</dd>' : '') +
        (err ? '<dt>' + esc(t('failed')) + '</dt><dd class="bad">' + esc(err) + '</dd>' : '') + '</dl><div class="ft"><button class="btn pri" data-act="dlg-close">' + esc(t('ok')) + '</button></div>');
    }).then(null, fail);
  }

  /* ---------- wave: preview with the WMS summary, confirm, submit, wait for the result ---------- */
  function sugLabel(s) { return s.kind === 'over' ? t('overdue') : s.kind === 'due' ? t('dueToday') : t('qty', s.th); }
  function sugCls(s) { return s.kind === 'over' ? 'over' : s.kind === 'due' ? 'due' : 'dense'; }
  function askWave(i) {
    if (S.busy || S.loading || !S.wave) return;
    if (S.wave.sugs[i] && isHeld(S.wave.sugs[i].g.carrierName)) return;   // the carrier on hold gets no wave
    var key = S.wave.sugs[i] && (S.wave.sugs[i].g.key + '|' + S.wave.sugs[i].kind + '|' + (S.wave.sugs[i].th || ''));
    precheck('wave').then(function (ok) {
      if (!ok) return;
      var s = S.wave.sugs.filter(function (x) { return x.g.key + '|' + x.kind + '|' + (x.th || '') === key; })[0];
      if (!s) return;
      S.busy = true; render();
      var cond = merge(condOf(s.g, s.extra), { endOrderCreateTime: null });
      return api('POST', U.summaryAll, cond).then(function (sum) {
        S.busy = false;
        var ids = (sum && sum.resultIds) || [];
        if (!ids.length) { S.notice = t('waveEmpty'); return refresh(); }
        var orders = +sum.orderNum || 0, first = !S.trial.wave;
        S.pending = { type: 'wave', sug: s, cond: cond, ids: ids, orders: orders, needTick: first && orders > TRIAL_SOFT_MAX };
        render();
        openDlg('<h3>' + esc(t('dlgWave')) + '</h3><dl><dt>' + esc(t('wh')) + '</dt><dd>' + esc(S.wh.code) + '</dd><dt>' + esc(t('line')) + '</dt><dd>' + esc(s.g.label) + '</dd>' +
          '<dt>' + esc(t('cond')) + '</dt><dd>' + esc(sugLabel(s)) + ' · ' + esc(t('condBase')) + '</dd><dt>SKU</dt><dd>' + fmt(ids.length) + '</dd><dt>' + esc(t('cOrders')) + '</dt><dd>' + fmt(orders) + '</dd></dl>' +
          (first ? '<div class="warn">' + esc(t('trialWave')) + (S.pending.needTick ? '<label class="ck"><input type="checkbox" data-bind="tick"> ' + esc(t('trialTick')) + '</label>' : '') + '</div>' : '') +
          '<div class="warn">' + esc(t('warnWave')) + '</div>' +
          '<div class="ft"><button class="btn" data-act="dlg-close">' + esc(t('cancel')) + '</button><button class="btn pri" data-act="wave-go"' + (S.pending.needTick ? ' disabled' : '') + '>' + esc(t('submitWave')) + '</button></div>');
      });
    }).then(null, fail);
  }
  function goWave() {
    var p = S.pending;
    if (!p || p.type !== 'wave' || S.busy) return;
    S.pending = null; S.busy = true; S.notice = t('waving') + '…'; closeDlg(); render();
    var known = S.wave.known, g = p.sug.g, started = Date.now();
    loadWh().then(function (wh) {
      if (wh.id !== S.wh.id) { whSeen(wh); throw new Error(t('whChanged') + ' ' + wh.code); }
      /* same body as the page's "Wave All": the search condition plus the result ids the summary returned */
      return api('POST', U.execute, { conditionInfo: p.cond, inventoryStatus: 'GENUINE', itemNumberType: 'SINGLE', itemSizeType: 'LARGE', resultIds: p.ids, wmsCarrierId: g.carrierId, lineId: g.lineId });
    }).then(function () {
      function look(n) {
        return api('POST', U.waveHist, { currentPage: 1, pageSize: 50, itemSizeType: 'LARGE' }).then(function (rows) {
          var mine = (rows || []).filter(function (r) { return !known[r.code] && same(r.wmsCarrierName, g.carrierName) && (!r.wmsLineName || same(r.wmsLineName, g.lineName)); })[0];
          if (mine && mine.waveStatus === 'FINISH') return mine;
          if (n >= WAVE_POLL_MAX) return mine || null;
          return new Promise(function (res) { setTimeout(res, WAVE_POLL_MS); }).then(function () { return look(n + 1); });
        });
      }
      return look(1);
    }).then(function (w) {
      S.trial.wave = true; writeJson(TRIAL_KEY, S.trial);
      var res = w ? { code: w.code, ok: +w.outboundOrderNum || 0, fail: +w.failOrderNum || 0, lack: +w.lackSkuNum || 0, tasks: +w.pickTaskNum || 0, done: w.waveStatus === 'FINISH' } : null;
      addLog({ type: 'wave', label: g.label, cond: sugLabel(p.sug), skus: p.ids.length, orders: p.orders, res: res, secs: Math.round((Date.now() - started) / 1000) });
      S.busy = false; S.notice = '';
      return refresh().then(function () {
        openDlg('<h3>' + esc(t('resWave')) + '</h3>' + (res ? '<dl><dt>' + esc(t('waveNo')) + '</dt><dd>' + esc(res.code) + '</dd><dt>' + esc(t('waved')) + '</dt><dd>' + fmt(res.ok) + ' ' + esc(t('orders')) + ' · ' + fmt(res.tasks) + ' ' + esc(t('pickTasks')) + '</dd>' +
          '<dt>' + esc(t('waveFail')) + '</dt><dd' + (res.fail ? ' class="bad"' : '') + '>' + fmt(res.fail) + ' ' + esc(t('orders')) + '</dd><dt>' + esc(t('lack')) + '</dt><dd>' + fmt(res.lack) + '</dd></dl>' : '<div class="warn">' + esc(t('waveUnknown')) + '</div>') +
          '<div class="ft"><button class="btn pri" data-act="dlg-close">' + esc(t('ok')) + '</button></div>');
      });
    }).then(null, function (e) {
      addLog({ type: 'wave', label: g.label, cond: sugLabel(p.sug), skus: p.ids.length, orders: p.orders, err: (e && e.message) || String(e) });
      S.notice = ''; fail(e);
    });
  }

  /* ---------- DOM ---------- */
  var host = document.createElement('div');
  host.id = HOST_ID;
  var root = host.attachShadow({ mode: 'open' });
  root.innerHTML = '<style>' + css() + '</style><button class="fab" data-act="open" hidden></button><div class="panel" hidden><div class="hd"></div><div class="tabs"></div><div class="body"></div><div class="bwrap" hidden></div><div class="foot" hidden></div></div><div class="ov" hidden><div class="dlg"></div></div>';
  (document.body || document.documentElement).appendChild(host);
  var $fab = root.querySelector('.fab'), $panel = root.querySelector('.panel'), $hd = root.querySelector('.hd'), $tabs = root.querySelector('.tabs'), $body = root.querySelector('.body'), $ov = root.querySelector('.ov'), $dlg = root.querySelector('.dlg'), $bwrap = root.querySelector('.bwrap');
  var $foot = root.querySelector('.foot');
  if (VIEW_ONLY) $panel.classList.add('vonly');
  if (PHONE) [$fab, $panel, $ov].forEach(function (x) { x.classList.add('ph'); });
  /* The dashboard tab: its element stays mounted, the tab only shows or hides it. */
  var Board = createBoard(S.lang, {
    header: function () { if (S.open && S.tab === 'board') render(); },
    status: function () { var el = $hd.querySelector('.bstatus'); if (el && S.tab === 'board') el.innerHTML = Board.statusHtml(); }
  });
  $bwrap.appendChild(Board.el);

  function chip(lv) { return '<span class="p ' + LCLS[lv] + '">' + LNAME[lv] + '</span>'; }
  function dot(c) { return '<i class="cd" style="background:' + c + '"></i>'; }
  function openDlg(html) { S.dlg = html; $dlg.innerHTML = html; $ov.hidden = false; }
  function closeDlg() { S.dlg = ''; $ov.hidden = true; }
  function renderFab() { $fab.hidden = S.open || /#\/login/.test(location.hash) || !token(); $fab.textContent = t('fab'); $fab.title = t('fabTip'); placeFab(); }
  function render() {
    renderFab();
    if (!S.open) return;
    var onBoard = S.tab === 'board', d = S.tab === 'log' || onBoard ? null : tabData(S.tab), wh = onBoard ? (Board.wh() || S.wh) : S.wh;
    var autoOpts = [[30, '30 s'], [60, '1 min'], [300, '5 min'], [0, t('off')]].map(function (o) { return '<option value="' + o[0] + '"' + (Board.autoSec() === o[0] ? ' selected' : '') + '>' + esc(o[1]) + '</option>'; }).join('');
    if (PHONE) $hd.innerHTML = '<div class="r1"><div class="ttl">' + esc(t('titleS')) + '</div>' + (wh ? '<span class="wh">' + esc(wh.code) + '</span>' : '') + '<span class="grow"></span>' +
      '<button class="btn pri" data-act="refresh"' + (S.busy || S.loading ? ' disabled' : '') + '>' + esc(t('refresh')) + '</button><button class="btn x" data-act="close" title="' + esc(t('close')) + '">✕</button></div>' +
      '<div class="r2">' + (onBoard ? '<span class="muted bstatus">' + Board.statusHtml() + '</span><select data-bind="board-auto" title="' + esc(t('auto')) + '">' + autoOpts + '</select>' :
        '<span class="muted">' + (S.loading ? esc(t('loading')) + (S.prog ? ' · ' + esc(S.prog) : '') + '…' : d ? esc(t('readAt')) + ' ' + whClock(d.at) + ' · ' + esc(readNote()) : esc(readNote())) + '</span><button class="btn sm" data-act="rules">' + esc(t('rules')) + '</button>') +
      '<button class="btn sm" data-act="lang">' + (S.lang === 'zh' ? 'EN' : '中文') + '</button></div>';
    else
    $hd.innerHTML = '<div class="ttl">' + esc(t('title')) + '</div>' + (wh ? '<span class="wh">' + esc(wh.code) + '</span>' : '') + (VIEW_ONLY ? '<span class="vo" title="' + esc(t('voNote')) + '">' + esc(t('vo')) + '</span>' : '') +
      (onBoard ? '<label class="muted">' + esc(t('auto')) + '<select data-bind="board-auto">' + autoOpts + '</select></label><span class="muted bstatus">' + Board.statusHtml() + '</span>' : '<span class="muted">' + (S.loading ? esc(t('loading')) + (S.prog ? ' · ' + esc(S.prog) : '') + '…' : d ? esc(t('readAt')) + ' ' + whClock(d.at) + '（' + esc(t('whTime')) + '）· ' + esc(readNote()) : esc(readNote())) + '</span>') +
      '<button class="btn pri" data-act="refresh"' + (S.busy || S.loading ? ' disabled' : '') + '>' + esc(t('refresh')) + '</button><span class="grow"></span>' +
      '<button class="btn" data-act="rules">' + esc(t('rules')) + '</button><button class="btn" data-act="lang">' + (S.lang === 'zh' ? 'EN' : '中文') + '</button><button class="btn" data-act="close" title="' + esc(t('close')) + '">✕</button>';
    $tabs.innerHTML = [['board', 'tabBoard'], ['prio', 'tabPrio'], ['wave', 'tabWave'], ['picker', 'tabPicker'], ['packer', 'tabPacker'], ['carrier', 'tabCarrier'], ['log', 'tabLog']].filter(function (x) { return !VIEW_ONLY || x[0] !== 'log'; }).map(function (x) { return '<div class="tab' + (S.tab === x[0] ? ' on' : '') + '" data-act="tab" data-id="' + x[0] + '">' + esc(PHONE && S.lang !== 'zh' ? TAB_SHORT[x[0]] : t(x[1])) + '</div>'; }).join('');
    if (PHONE) { var onTab = $tabs.querySelector('.tab.on'); if (onTab) $tabs.scrollLeft = Math.max(0, onTab.offsetLeft - 70); }
    $foot.hidden = true;
    $body.hidden = onBoard; $bwrap.hidden = !onBoard; Board.setActive(onBoard);
    if (onBoard) return;
    var top = (S.error ? '<div class="msg bad">' + esc(S.error) + '</div>' : '') + (S.notice ? '<div class="msg warnbox">' + esc(S.notice) + '</div>' : '') + (S.busy ? '<div class="msg info">' + esc(t('busy')) + '…</div>' : '');
    $body.innerHTML = top + (S.tab === 'log' ? logView() : !d ? '<div class="empty">' + esc(S.loading ? t('loading') + (S.prog ? ' · ' + S.prog : '') + '…' : t('notRead')) + '</div>' : S.tab === 'wave' ? waveView() : S.tab === 'picker' ? pickerView() : S.tab === 'packer' ? packerView() : S.tab === 'carrier' ? carrierView() : prioView());
    if (PHONE && S.tab === 'prio' && d) { $foot.innerHTML = prioFoot(); $foot.hidden = false; }
  }
  function kpi(k, v, s, cls) { return '<div class="kpi' + (cls ? ' ' + cls : '') + '"><div class="k">' + esc(k) + '</div><div class="v">' + v + '</div><div class="s">' + (s || '&nbsp;') + '</div></div>'; }
  function dis() { return S.busy || S.loading ? ' disabled' : ''; }

  function prioView() {
    var tasks = S.prio.tasks, el = tasks.filter(function (x) { return x.eligible; }), aw = tasks.filter(function (x) { return x.status === 'OBTAINED'; }), un = tasks.filter(function (x) { return x.status === 'CREATED'; });
    function sum(a) { return a.reduce(function (s, x) { return s + x.orders; }, 0); }
    var pickers = {}, list = changes(), sel = list.filter(isSel), groups = groupsOf(list), trial = trialPrio();
    aw.forEach(function (x) { if (x.picker) pickers[x.picker] = 1; });
    var one = function (x) { return x.skus <= S.rules.singleSkuMax; };
    var ov = stratOn() === 'overdue', ag = stratOn() === 'age', held = heldFam(), free = el.filter(function (x) { return !isHeld(x.carrier); });
    var topLow = ag ? free.filter(function (x) { return ageRank(x) === 0 && x.cur !== 'VERY_URGENT'; }).length : free.filter(function (x) { return (ov || one(x)) && x.over && x.cur !== 'VERY_URGENT'; }).length, singleLow = ag ? el.filter(function (x) { return x.first; }).length : free.filter(function (x) { return (ov ? x.due : one(x) && !x.over) && RANK[x.cur] < RANK.URGENT; }).length;
    var heldHigh = held ? el.filter(function (x) { return isHeld(x.carrier) && x.cur !== 'TRIVIAL'; }).length : 0;
    var last = S.log.filter(function (e) { return e.type === 'prio' || e.type === 'undo'; })[0];
    var h = '<div class="kpis">' +
      kpi(t('await'), fmt(aw.length) + ' ' + esc(t('tasks')), fmt(sum(aw)) + ' ' + esc(t('orders')) + ' · ' + Object.keys(pickers).length + ' ' + esc(t('pickers'))) +
      kpi(t('unassigned'), fmt(un.length) + ' ' + esc(t('tasks')), fmt(sum(un)) + ' ' + esc(t('orders'))) +
      kpi(t(ag ? 'ageTop' : ov ? 'mustFirstO' : 'mustFirst'), fmt(topLow) + ' ' + esc(t('tasks')), (held ? esc(t('holdLow', held)) + ' ' + fmt(heldHigh) : ag ? esc(t('ageRead')) + ' ' + fmt(singleLow) + ' / ' + fmt(el.length) : esc(t(ov ? 'dueLow' : 'singleLow')) + ' ' + fmt(singleLow)) + ' ' + esc(t('tasks')), topLow ? 'bad' : '') +
      kpi(t('toChange'), fmt(list.length) + ' ' + esc(t('tasks')), esc(t('restOk')) + ' ' + fmt(el.length - list.length), 'act') + '</div>';
    if (PHONE) return h + prioPhone(el, list, sel, groups, trial);
    h += '<div class="card"><div class="rule"><b>' + esc(t('strat')) + '</b>' + stratSwitch() + ruleLines().map(function (r) { return '<i>' + chip(r[0]) + ' ' + esc(r[1]) + '</i>'; }).join('') +
      '<button class="btn" data-act="rules">' + esc(t('editRule')) + '</button></div>' + dueNote() +
      '<div class="rule fc"><b>' + esc(t('focus')) + '</b>' + focusSwitch() + '</div>' + holdBar() +
      (VIEW_ONLY ? '<div class="bar"><span class="vo">' + esc(t('vo')) + '</span><span class="muted">' + esc(t('voNote')) + '</span></div></div>' : (trial && sel.length ? '<div class="trial">' + esc(t('trialPrio')) + '</div>' : '') +
      '<div class="bar"><button class="btn pri big" data-act="prio-ask"' + (sel.length && !S.busy && !S.loading ? '' : ' disabled') + '>' + esc(trial ? t('runTrial') : t('run', sel.length)) + '</button>' +
      '<button class="btn big" data-act="undo"' + dis() + '>' + esc(t('undo')) + '</button><span class="muted">' + esc(t('lastRun')) + colon() + (last ? logWhen(last) + ' · ' + logWhat(last) + ' · ' + logRes(last) : esc(t('none'))) + '</span></div></div>');
    h += ageUnHtml(list, false);
    if (!groups.length) h += '<div class="empty">' + esc(t('nothing')) + '</div>';
    groups.forEach(function (g) {
      var open = !S.collapsed[g.key], all = g.rows.every(function (c) { return !S.unsel[c.task.id]; });
      h += '<div class="card"><div class="ch"><span class="grp" data-act="fold" data-id="' + g.key + '"><span class="tw">' + (open ? '▾' : '▸') + '</span><b>' + esc(g.title) + '</b> <span class="cnt">' + g.rows.length + ' ' + esc(t('tasks')) + '</span></span><span class="grow"></span>' +
        (g.down ? '<label class="ck"><input type="checkbox" data-bind="down"' + (S.rules.includeDown ? ' checked' : '') + '> ' + esc(t('inclDown')) + '</label>' : '<label class="ck"><input type="checkbox" data-bind="all" data-id="' + g.key + '"' + (all ? ' checked' : '') + '> ' + esc(t('selAll')) + '</label>') + '</div>';
      if (open) h += '<div class="scroll"><table>' + prioHead(true) + g.rows.map(function (c) { return prioRow(c.task, c, g.down && !S.rules.includeDown); }).join('') + '</table></div>';
      h += '</div>';
    });
    var rest = el.filter(function (x) { return !list.some(function (c) { return c.task === x; }); });
    if (stratOn() === 'age') rest.sort(byFirst);
    h += '<div class="card"><div class="ch"><span class="grp" data-act="rest"><span class="tw">' + (S.showRest ? '▾' : '▸') + '</span><b>' + esc(t('noChange')) + '</b> <span class="cnt">' + rest.length + ' ' + esc(t('tasks')) + '</span></span></div>' +
      (S.showRest ? '<div class="scroll"><table>' + prioHead(false) + rest.slice(0, 300).map(function (x) { return prioRow(x, null, false); }).join('') + '</table></div>' : '') + '</div>';
    return h;
  }
  /* The four levels of the strategy in use, as [level, text], highest first. */
  function ruleLines() {
    var base = baseLines(), f = focusOn();
    if (!f) return base;
    return [[base[0][0], f + colon() + base[0][1]], [base[1][0], f + colon() + base[1][1]], ['NORMAL', f + colon() + t('rfRest')], ['TRIVIAL', tf('rfHold')]];
  }
  function focusSwitch() {
    return '<span class="sw">' + [['none', t('fcNone')], ['UPS', t('fcFirst', 'UPS')], ['FedEx', t('fcFirst', 'FedEx')]].map(function (o) {
      return '<button data-act="focus" data-id="' + o[0] + '"' + ((focusOn() || 'none') === o[0] ? ' class="on' + (o[0] === 'none' ? '' : ' warn') + '"' : '') + '>' + esc(o[1]) + '</button>';
    }).join('') + '</span>';
  }
  function holdBar() { return heldFam() ? '<div class="hold">' + esc(tf('holdBar')) + '</div>' : ''; }
  function baseLines() {
    var n = S.rules.singleSkuMax, hot = S.rules.hotLines.join(' / ');
    if (stratOn() === 'age') {
      var st = ageSteps(), d = st.d, k = st.n, md = function (i) { return d[i] ? ' ' + d[i].slice(5) : ''; };
      return [['VERY_URGENT', k ? t('raTop') + md(0) + ' → ' + d[k].slice(5) : t('ra1') + md(0)], ['URGENT', t(k ? 'raNext' : 'ra2') + md(k + 1)], ['NORMAL', t(k ? 'raNext' : 'ra3') + md(k + 2)],
        ['TRIVIAL', t('ra4') + (d[k + 3] ? ' ' + d[k + 3].slice(5) + (d.length > k + 4 ? ' → ' + d[d.length - 1].slice(5) : '') : '')]];
    }
    if (stratOn() === 'overdue') return [['VERY_URGENT', t('ro1')], ['URGENT', t('ro2')], ['NORMAL', t('ro3', n) + ' ' + hot], ['TRIVIAL', t('rule4')]];
    var third = S.rules.thirdFirst ? 'NORMAL' : 'TRIVIAL', fourth = S.rules.thirdFirst ? 'TRIVIAL' : 'NORMAL';
    return [['VERY_URGENT', t('rule1', n)], ['URGENT', t('rule2', n)], [third, t('rule3') + ' ' + hot], [fourth, t('rule4')]];
  }
  function stratSwitch() {
    return '<span class="sw">' + [['efficiency', 'stEff'], ['overdue', 'stOver'], ['age', PHONE ? 'stAgeS' : 'stAge']].map(function (o) {
      return '<button data-act="strat" data-id="' + o[0] + '"' + (stratOn() === o[0] ? ' class="on"' : '') + '>' + esc(t(o[1])) + '</button>';
    }).join('') + '</span>';
  }
  /* Under the rule bar: which WMS option "due today" was taken from, or why that level is empty. */
  function ageNote() {
    var a = S.prio && S.prio.age;
    if (!a) return '';
    if (a.bad) return '<div class="rnote bad">' + esc(t('ageBad')) + '</div>';
    return ageTopSel() + '<div class="rnote">' + esc(t('ageVia')) + '</div>' + (a.fail ? '<div class="rnote bad">' + esc(t('ageFail', a.fail)) + '</div>' : '');
  }
  function ageTopSel() {
    var d = ageSteps().d, top = S.rules.ageTop;
    if (!d.length) return '';
    var cur = top && top > d[0] ? top : '', opts = d.slice(1);
    if (cur && opts.indexOf(cur) < 0) { opts.push(cur); opts.sort(); }      // a chosen date with no task of its own still counts
    return '<div class="agetop"><b>' + esc(t('ageTopL')) + '</b><select data-bind="age-top"' + dis() + '><option value="">' + esc(t('ageTopNone')) + ' (' + d[0].slice(5) + ')</option>' +
      opts.map(function (v) { return '<option value="' + v + '"' + (v === cur ? ' selected' : '') + '>' + v.slice(5) + '</option>'; }).join('') + '</select></div>';
  }
  /* The card of top-date tasks that are still unassigned; a task that also has a suggested change shows it, with its checkbox. */
  function ageUnHtml(list, phone) {
    var au = ageUn();
    if (!au) return '';
    var byId = {}, open = !S.collapsed.ageun;
    list.forEach(function (c) { byId[c.task.id] = c; });
    var h = '<div class="card ageun"><div class="' + (phone ? 'gh' : 'ch') + '"><span class="grp" data-act="fold" data-id="ageun"><span class="tw">' + (open ? '▾' : '▸') + '</span><b>' + esc(au.title) + '</b> <span class="cnt">' + au.rows.length + ' ' + esc(t('tasks')) + ' / ' + fmt(au.orders) + ' ' + esc(t('orders')) + '</span></span></div>';
    if (open && au.rows.length) h += phone ? au.rows.slice(0, S.more.ageun ? 300 : MORE).map(function (x) { return prioItem(x, byId[x.id] || null, false); }).join('') + moreBtn('ageun', Math.min(au.rows.length, 300)) :
      '<div class="scroll"><table>' + prioHead(true) + au.rows.map(function (x) { var c = byId[x.id]; return c ? prioRow(x, c, false) : prioRow(x, null, false).replace('<tr>', '<tr><td></td>'); }).join('') + '</table></div>';
    return h + '</div>';
  }
  function ageChip(x) { return stratOn() === 'age' && x.first ? '<span class="why age">' + esc(firstText(x)) + '</span>' : ''; }
  function dueNote() {
    if (stratOn() === 'age') return ageNote();
    var p = S.prio, dl = p && p.dl;
    if (stratOn() !== 'overdue' || !dl) return '';
    function warn(m) { return '<div class="rnote bad">' + esc(m) + '</div>'; }
    if (dl.failed) return warn(t('dueFail'));
    if (!dl.due) return warn(t('dueNone') + ' ' + (dl.all.join(', ') || '—'));
    if (p.dueErr) return warn(t('dueRead') + ' ' + p.dueErr);
    return p.dueAll ? warn(t('dueAll')) : '<div class="rnote">' + esc(t('dueVia')) + ' "' + esc(dl.label) + '"</div>';
  }
  /* Phone layout of the priority tab: one block per task instead of a wide table. The apply button is in the fixed footer (prioFoot). */
  function prioItem(x, c, off) {
    var body = '<div class="m"><div class="l1"><span class="code">' + esc(x.code) + '</span><span class="grow"></span><span class="cnt">' + x.orders + ' ' + esc(t('orders')) + ' · ' + x.skus + ' SKU</span></div>' +
      '<div class="l2">' + dot(carrierColor(x.carrier)) + esc(x.carrier + ' / ' + x.line) + (x.zone ? ' · ' + esc(x.zone) : '') + (x.picker ? ' · ' + esc(x.picker) : '') + '</div>' +
      '<div class="chg">' + chip(x.cur) + (c ? '<span class="arrow">→</span>' + chip(c.to) + c.why.map(function (w) { return '<span class="why ' + w[0] + '">' + esc(w[1]) + '</span>'; }).join('') : ageChip(x)) + '</div></div>';
    return c ? '<label class="it' + (off ? ' off' : '') + '"><input type="checkbox" data-bind="row" data-id="' + esc(x.id) + '"' + (isSel(c) ? ' checked' : '') + (off ? ' disabled' : '') + '>' + body + '</label>' : '<div class="it">' + body + '</div>';
  }
  function moreBtn(key, n) { return n > MORE ? '<div class="more" data-act="more" data-id="' + key + '">' + esc(S.more[key] ? t('showLess') : t('showMore', n - MORE)) + '</div>' : ''; }
  function prioPhone(el, list, sel, groups, trial) {
    var h = '<div class="card"><div class="rule" data-act="rule-fold"><span class="tw">' + (S.ruleOpen ? '▾' : '▸') + '</span><b>' + esc(t('curRule')) + '</b><span>' + (S.ruleOpen ? '' : esc(t('ruleTap'))) + '</span><span class="grow"></span><button class="btn sm" data-act="rules">' + esc(t('editRule')) + '</button></div>' +
      '<div class="swrow">' + stratSwitch() + '</div>' +
      '<div class="swrow"><div class="swl">' + esc(t('focus')) + '</div>' + focusSwitch() + '</div>' + holdBar() +
      (S.ruleOpen ? '<div class="rlist">' + ruleLines().map(function (r) { return '<div>' + chip(r[0]) + ' ' + esc(r[1]) + '</div>'; }).join('') + '</div>' : '') + dueNote() + '</div>';
    if (trial && sel.length && !VIEW_ONLY) h += '<div class="msg warnbox">' + esc(t('trialPrio')) + '</div>';
    h += ageUnHtml(list, true);
    if (!groups.length) h += '<div class="empty">' + esc(t('nothing')) + '</div>';
    groups.forEach(function (g) {
      var open = !S.collapsed[g.key], all = g.rows.every(function (c) { return !S.unsel[c.task.id]; }), rows = S.more[g.key] ? g.rows : g.rows.slice(0, MORE);
      h += '<div class="card"><div class="gh"><span class="grp" data-act="fold" data-id="' + g.key + '"><span class="tw">' + (open ? '▾' : '▸') + '</span><b>' + esc(g.title) + '</b> <span class="cnt">' + g.rows.length + ' ' + esc(t('tasks')) + '</span></span><span class="grow"></span>' +
        (g.down ? '<label class="ck"><input type="checkbox" data-bind="down"' + (S.rules.includeDown ? ' checked' : '') + '> ' + esc(t('inclDown')) + '</label>' : '<label class="ck"><input type="checkbox" data-bind="all" data-id="' + g.key + '"' + (all ? ' checked' : '') + '> ' + esc(t('allS')) + '</label>') + '</div>' +
        (open ? rows.map(function (c) { return prioItem(c.task, c, g.down && !S.rules.includeDown); }).join('') + moreBtn(g.key, g.rows.length) : '') + '</div>';
    });
    var rest = el.filter(function (x) { return !list.some(function (c) { return c.task === x; }); });
    if (stratOn() === 'age') rest.sort(byFirst);
    h += '<div class="card"><div class="gh"><span class="grp" data-act="rest"><span class="tw">' + (S.showRest ? '▾' : '▸') + '</span><b>' + esc(t('noChange')) + '</b> <span class="cnt">' + rest.length + ' ' + esc(t('tasks')) + '</span></span></div>' +
      (S.showRest ? rest.slice(0, S.more.rest ? 300 : MORE).map(function (x) { return prioItem(x, null, false); }).join('') + moreBtn('rest', Math.min(rest.length, 300)) : '') + '</div>';
    return h;
  }
  function prioFoot() {
    if (VIEW_ONLY) return '<div class="last"><span class="vo">' + esc(t('vo')) + '</span> ' + esc(t('voNote')) + '</div>';
    var sel = changes().filter(isSel), trial = trialPrio(), last = S.log.filter(function (e) { return e.type === 'prio' || e.type === 'undo'; })[0];
    return '<div class="r"><button class="btn pri" data-act="prio-ask"' + (sel.length && !S.busy && !S.loading ? '' : ' disabled') + '>' + esc(trial ? t('runTrial') : t('run', sel.length)) + '</button><button class="btn" data-act="undo"' + dis() + '>' + esc(t('undo')) + '</button></div>' +
      '<div class="last">' + esc(t('lastRun')) + colon() + (last ? logWhen(last) + ' · ' + logWhat(last) + ' · ' + logRes(last) : esc(t('none'))) + '</div>';
  }
  function prioHead(box) {
    return '<tr>' + (box ? '<th style="width:30px"></th>' : '') + '<th>' + esc(t('cTask')) + '</th><th>' + esc(t('cWave')) + '</th><th>' + esc(t('cLine')) + '</th><th class="num">' + esc(t('cOrders')) + '</th><th class="num">' + esc(t('cSku')) + '</th><th class="num">' + esc(t('cDens')) +
      '</th><th>' + esc(t('cZone')) + '</th><th>' + esc(t('cLevel')) + '</th><th>' + esc(t('cState')) + '</th><th>' + esc(t('cPicker')) + '</th><th>' + esc(t('cChange')) + '</th><th>' + esc(t('cWhy')) + '</th></tr>';
  }
  function prioRow(x, c, off) {
    return '<tr' + (off ? ' class="off"' : '') + '>' + (c ? '<td><input type="checkbox" data-bind="row" data-id="' + esc(x.id) + '"' + (isSel(c) ? ' checked' : '') + (off ? ' disabled' : '') + '></td>' : '') +
      '<td class="b">' + esc(x.code) + '</td><td class="dim">' + esc(x.wave.replace(/^.*-(\d+-\d+)$/, '$1')) + '</td><td>' + dot(carrierColor(x.carrier)) + esc(x.carrier + ' / ' + x.line) + '</td><td class="num b">' + x.orders + '</td><td class="num">' + x.skus +
      '</td><td class="num">' + density(x).toFixed(1) + '</td><td>' + esc(x.zone) + '</td><td>' + esc(x.level) + '</td><td>' + esc(x.statusLabel) + '</td><td>' + esc(x.picker || '—') + '</td><td>' + chip(x.cur) + (c ? '<span class="arrow">→</span>' + chip(c.to) : '') +
      '</td><td>' + (c ? c.why.map(function (w) { return '<span class="why ' + w[0] + '">' + esc(w[1]) + '</span>'; }).join('') : ageChip(x)) + '</td></tr>';
  }

  function waveView() {
    var w = S.wave, gs = w.groups.filter(function (g) { return g.cnt.all > 0; }), ths = S.rules.waveQty, minTh = ths[ths.length - 1], hasDue = !!(w.dl && w.dl.due) && !w.dueErr,
      held = heldFam(), sugN = w.sugs.filter(function (s) { return !isHeld(s.g.carrierName); }).length, fcCard = '<div class="card">' + (PHONE ? '<div class="swrow top"><div class="swl">' + esc(t('focus')) + '</div>' + focusSwitch() + '</div>' : '<div class="rule fc top"><b>' + esc(t('focus')) + '</b>' + focusSwitch() + '</div>') + holdBar() + '</div>',
      dueWhy = hasDue || !w.dl ? '' : w.dueErr ? t('dueRead') + ' ' + w.dueErr : w.dl.failed ? t('dueFail') : t('dueNone') + ' ' + (w.dl.all.join(', ') || '—');
    function tot(f) { return gs.reduce(function (a, g) { return a + f(g); }, 0); }
    var h = '<div class="kpis">' + kpi(t('poolAll'), fmt(tot(function (g) { return g.cnt.all; })) + ' ' + esc(t('orders')), esc(t('poolSame'))) +
      kpi(t('poolOver'), fmt(tot(function (g) { return g.cnt.over; })) + ' ' + esc(t('orders')), hasDue ? esc(t('dueToday')) + ' ' + fmt(tot(function (g) { return g.cnt.due || 0; })) + ' ' + esc(t('orders')) : esc(t('mustToday')), tot(function (g) { return g.cnt.over; }) ? 'bad' : '') +
      kpi(t('wavedToday'), fmt(w.today.n) + (w.today.more ? '+' : '') + ' ' + esc(t('waves')), fmt(w.today.orders) + ' ' + esc(t('orders')) + ' · ' + fmt(w.today.tasks) + ' ' + esc(t('pickTasks'))) +
      kpi(t('sugWaves'), fmt(sugN) + ' ' + esc(t('waves')), esc(held ? t('sugHold', held) : t('sugOrder')), 'act') + '</div>' + fcCard;
    if (!gs.length) return h + '<div class="empty">' + esc(t('noPool')) + '</div>';
    /* bands: >= th1, th2..th1-1, ..., 2..minTh-1, 1 */
    var bands = ths.map(function (th, i) { return { label: i === 0 ? '≥' + th : th + '–' + (ths[i - 1] - 1), get: function (g) { return (g.cnt.q[th] || 0) - (i === 0 ? 0 : (g.cnt.q[ths[i - 1]] || 0)); }, hot: true }; });
    if (minTh > 2) bands.push({ label: '2–' + (minTh - 1), get: function (g) { return (g.cnt.ge2 || 0) - (g.cnt.q[minTh] || 0); } });
    bands.push({ label: t('one'), get: function (g) { return g.cnt.all - (g.cnt.ge2 || 0); } });
    /* Phone: the pool and the suggestions as blocks; no wave button (waves are made on the computer). */
    if (PHONE) {
      h += '<div class="card"><div class="ch"><b>' + esc(t('poolTitle')) + '</b></div>' + gs.map(function (g) {
        return '<div class="row' + (isHeld(g.carrierName) ? ' held' : '') + '"><div class="rh"><span class="nm">' + dot(g.color) + esc(g.label) + '</span>' + (isHeld(g.carrierName) ? '<span class="why hold">' + esc(t('onHold')) + '</span>' : '') + '<span class="grow"></span><span class="big">' + fmt(g.cnt.all) + '</span></div><div class="chips">' +
          (g.cnt.over ? '<span class="bad"><b>' + esc(t('overdue')) + ' ' + fmt(g.cnt.over) + '</b></span>' : '') +
          (g.cnt.due ? '<span class="duec"><b>' + esc(t('dueToday')) + ' ' + fmt(g.cnt.due) + '</b></span>' : '') +
          bands.map(function (b) { var v = b.get(g); return v > 0 ? '<span>' + esc(t('perSku')) + ' ' + esc(b.label) + ' <b>' + fmt(v) + '</b></span>' : ''; }).join('') + '</div></div>';
      }).join('') + '</div>';
      var shownP = w.sugs.filter(function (sg) { return !isHeld(sg.g.carrierName); });
      h += '<div class="card"><div class="ch"><b>' + esc(t('sugTitle')) + '</b><span class="cnt">' + esc(held ? t('sugHold', held) : t('sugOrder')) + '</span></div>' +
        (shownP.length ? shownP.map(function (sg, i) {
          return '<div class="row"><div class="rh"><span class="no">' + (i + 1) + '</span><span class="nm">' + dot(sg.g.color) + esc(sg.g.label) + '</span><span class="grow"></span><span class="why ' + sugCls(sg) + '">' + esc(sugLabel(sg)) + '</span></div>' +
            '<div class="mut"><b>' + fmt(sg.orders) + ' ' + esc(t('orders')) + '</b> / ' + fmt(sg.skus) + ' ' + esc(t('skus')) + (sg.skus ? ' · ' + esc(t('avg')) + ' ' + (sg.orders / sg.skus).toFixed(1) : '') + '</div></div>';
        }).join('') : '<div class="empty small">' + esc(t('noSug')) + '</div>') + (dueWhy ? '<div class="rnote bad">' + esc(dueWhy) + '</div>' : '') + '<div class="note">' + esc(t('waveDesk')) + '</div></div>';
      return h;
    }
    var maxOver = Math.max.apply(null, gs.map(function (g) { return g.cnt.over; }).concat([1])), maxDue = Math.max.apply(null, gs.map(function (g) { return g.cnt.due || 0; }).concat([1])), maxBand = 1;
    gs.forEach(function (g) { bands.forEach(function (b) { if (b.hot) maxBand = Math.max(maxBand, b.get(g)); }); });
    function heat(v, max, rgb) { var a = v > 0 ? 0.08 + v / max * 0.5 : 0; return '<td class="num"' + (a ? ' style="background:rgba(' + rgb + ',' + a.toFixed(2) + ')"' : '') + '>' + (v > 0 ? fmt(v) : '<span class="dim">·</span>') + '</td>'; }
    h += '<div class="card"><div class="ch"><b>' + esc(t('poolTitle')) + '</b><span class="cnt">' + esc(t('poolSub')) + '</span></div><div class="scroll"><table><tr><th>' + esc(t('line')) + '</th><th class="num">' + esc(t('cPool')) + '</th><th class="num">' + esc(t('overdue')) + '</th>' + (hasDue ? '<th class="num">' + esc(t('dueToday')) + '</th>' : '') +
      bands.map(function (b) { return '<th class="num">' + esc(t('perSku')) + ' ' + esc(b.label) + '</th>'; }).join('') + '</tr>' +
      gs.map(function (g) {
        return '<tr' + (isHeld(g.carrierName) ? ' class="held"' : '') + '><td class="b">' + dot(g.color) + esc(g.label) + (isHeld(g.carrierName) ? ' <span class="why hold">' + esc(t('onHold')) + '</span>' : '') + '</td><td class="num b">' + fmt(g.cnt.all) + '</td>' + heat(g.cnt.over, maxOver, '217,45,32') + (hasDue ? heat(g.cnt.due || 0, maxDue, '247,144,9') : '') +
          bands.map(function (b) { var v = b.get(g); return b.hot ? heat(v, maxBand, '47,107,255') : '<td class="num dim">' + (v > 0 ? fmt(v) : '·') + '</td>'; }).join('') + '</tr>';
      }).join('') + '</table></div></div>';
    h += '<div class="card"><div class="ch"><b>' + esc(t('sugTitle')) + '</b><span class="cnt">' + esc(t('sugSub')) + '</span><span class="grow"></span><button class="btn" data-act="rules">' + esc(t('editRule')) + '</button></div>';
    if (!sugN) h += '<div class="empty small">' + esc(t('noSug')) + '</div>';
    var shown = 0;
    w.sugs.forEach(function (s, i) {
      if (isHeld(s.g.carrierName)) return;
      h += '<div class="wave"><div class="no">' + (++shown) + '</div><div class="b">' + dot(s.g.color) + esc(s.g.label) + '</div><div><span class="why ' + sugCls(s) + '">' + esc(sugLabel(s)) + '</span></div>' +
        '<div><span class="big">' + fmt(s.orders) + ' ' + esc(t('orders')) + '</span> <span class="muted">/ ' + fmt(s.skus) + ' ' + esc(t('skus')) + (s.skus ? ' · ' + esc(t('avg')) + ' ' + (s.orders / s.skus).toFixed(1) : '') + '</span></div>' +
        (VIEW_ONLY ? '' : '<button class="btn pri" data-act="wave-ask" data-id="' + i + '"' + dis() + '>' + esc(t('preview')) + '</button>') + '</div>';
    });
    return h + '<div class="note">' + esc(t('sugNote', minTh)) + (dueWhy ? ' ' + esc(dueWhy) : '') + '</div></div>';
  }

  /* Per picker: tasks taken today split by carrier, done, in progress, still to pick, location visits. */
  /* Order of a picker's open tasks (requested 2026-11-29): the task being picked first, then by priority
     (Very Urgent first), then by pick task code ascending. Codes compare numerically, so ...-84 comes before ...-219. */
  /* Pick start / end time as WMS sends it: epoch milliseconds or "YYYY-MM-DD HH:MM:SS". Shown in warehouse time;
     the date is added only when it is not today. key sorts chronologically for either form. */
  function tm(v) {
    if (v == null || v === '') return null;
    if (typeof v === 'number' || /^\d{11,}$/.test(v)) {
      var n = nowIn(S.wh ? S.wh.tz : 'America/New_York', new Date(+v)), hm = pad(n.hour) + ':' + pad(n.minute);
      return wall(n.date, hm, ':' + pad(Math.floor(+v / 1000) % 60));
    }
    var m = /(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(:\d{2})?/.exec(String(v));
    return m ? wall(m[1], m[2], m[3] || ':00') : null;
  }
  function wall(d, hm, sec) {
    return { d: d, hm: hm, key: d + ' ' + hm + sec, ms: Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10), +hm.slice(0, 2), +hm.slice(3, 5), +sec.slice(1)) };
  }
  /* Time used by a task: end minus start; for a task still being picked, from start until now. '' when unknown. */
  function usedText(x) {
    var a = tm(x.start), b = x.kind === 'dn' ? tm(x.end) : x.kind === 'pk' ? tm(Date.now()) : null;
    if (!a || !b || b.ms < a.ms) return '';
    var m = Math.round((b.ms - a.ms) / 60000), txt = durText(m);
    return x.kind === 'pk' ? t('soFar', txt) : txt;
  }
  function durText(m) { return m < 1 ? '<1 ' + t('uMin') : m < 60 ? m + ' ' + t('uMin') : Math.floor(m / 60) + ' ' + t('uHr') + ' ' + pad(m % 60) + ' ' + t('uMin'); }
  /* Last finished pick task of a picker and how long he has been without one in picking (requested 2026-12-02).
     last: end time of the task he finished last; for a task noticed as finished between two reads, the moment it was noticed (shown with ≈).
     idle (minutes): now minus last, only while none of his tasks is in picking; -1 = picking now, -2 = nothing finished yet. */
  function pkLast(p, day) { return p.last ? (p.lastGuess ? '≈' : '') + (p.last.d === day ? p.last.hm : p.last.d.slice(5) + ' ' + p.last.hm) : ''; }
  function pkIdle(p) { return p.idle >= 0 ? durText(p.idle) : ''; }
  /* A picker idle for longer than this is taken as no longer on site (requested 2026-12-04): he is listed in a group of his own
     below the others. The column sort applies inside each group separately, so the two groups never mix. */
  var AWAY_MIN = 60;
  function tmText(v, day) { var o = tm(v); return o ? (o.d === day ? o.hm : o.d.slice(5) + ' ' + o.hm) : ''; }
  /* Finished tasks: the one finished last comes first. */
  function finOrder(a, b) {
    var x = tm(a.end), y = tm(b.end), kx = a.guess ? '~' : x ? x.key : '', ky = b.guess ? '~' : y ? y.key : '';   // just finished (no time yet) first
    return (kx < ky ? 1 : kx > ky ? -1 : 0) || String(a.code).localeCompare(String(b.code), undefined, { numeric: true });
  }
  function openOrder(a, b) {
    return (b.kind === 'pk') - (a.kind === 'pk') || RANK[b.cur] - RANK[a.cur] || String(a.code).localeCompare(String(b.code), undefined, { numeric: true });
  }
  /* Picker score (v1.12.0, 2026-12-05). Orders per hour is not fair: a task of one SKU with many pieces is quick, a task of many SKUs
     is slow. So each finished task gets standard minutes from what it contains, and a picker's score is
       standard minutes of his finished tasks / minutes he actually took x 100.
     The numbers are a least-squares fit on 8,083 finished picking tasks of GAE (created 2026-11-28 to 12-05, 60 pickers), scaled so
     that all of them together score 100: orders alone explained 12 % of the time taken, with SKUs, aisles and location level
     about 50 %. Locations are not in it: they nearly equal the SKU count (correlation 0.94 on 90 tasks) and would cost one
     request per task. A task longer than STD.cap minutes counts as STD.cap (a break inside a task; about 1 % of tasks).
     Fixed numbers, not refitted per day: single days gave unstable values (1.5 to 3.5 minutes per SKU). Other warehouses use
     the same numbers until they are fitted for them. */
  var STD = { base: 1.8, sku: 1.9, aisle: 0.65, order: 0.16, low: 1.5, high: 0.4, cap: 60, few: 10 };
  function stdMin(x) { return Math.max(0.5, STD.base + STD.sku * (x.skus || 0) + STD.aisle * (x.aisles || 0) + STD.order * (x.orders || 0) + (x.lt === 'L' ? STD.low : x.lt === 'H' ? STD.high : 0)); }
  /* Standard and actual minutes of a finished task; null when its times are not known (a task only noticed as finished). */
  function scoreOf(x) {
    if (x.kind !== 'dn' || x.guess) return null;
    var a = tm(x.start), b = tm(x.end);
    return a && b && b.ms > a.ms ? { std: stdMin(x), act: Math.min((b.ms - a.ms) / 60000, STD.cap) } : null;
  }
  function scoreSet(o) { o.score = o.scN && o.act > 0 ? Math.round(o.std / o.act * 100) : null; return o; }
  function scoreCls(o) { return o.scN < STD.few ? ' few' : o.score >= 110 ? ' hi' : o.score < 85 ? ' lo' : ''; }
  function scoreTds(o) {
    var none = '<span class="dim">·</span>';
    return '<td class="num sc' + (o.score == null ? '' : scoreCls(o)) + '" title="' + esc(t('scoreTip')) + '">' + (o.score == null ? none : '<b>' + o.score + '</b>') + '</td><td class="num mins">' + (o.score == null ? none : fmt(Math.round(o.std)) + ' / ' + fmt(Math.round(o.act))) + '</td>';
  }
  /* Idle between tasks (v1.13.0, requested 2026-12-17). For each task of a picker that has a start time (finished today, or being
     picked now): the time from the end of the task he finished before it to its start. Tasks are taken in order of start time and
     the latest end so far is the reference, so tasks that overlap give 0, never a negative gap. A task only noticed as finished
     has no end time yet: the moment it was noticed stands in, and the gap after it is shown with an approximately sign.
     Sets p.idleSum (minutes, all gaps of the day), p.gapN, p.gapApprox, and writes each gap into `into` by task id.
     The time since his last task ended is not part of the sum: that is the Idle column. */
  var GAP_WARN = 15, GAP_BAD = 30;
  function gapSet(p, into) {
    var seq = p.fin.concat(p.open.filter(function (x) { return x.kind === 'pk'; })).map(function (x) {
      var a = tm(x.start), b = x.kind === 'dn' ? tm(x.guess ? x.goneAt : x.end) : null;
      return { x: x, a: a, b: b, k: a ? a.ms : b ? b.ms : 0 };
    }).filter(function (o) { return o.k; }).sort(function (m, n) { return m.k - n.k; }), prev = null, sum = 0;
    p.gapN = 0; p.gapApprox = false;
    seq.forEach(function (o) {
      if (prev && o.a) { var m = Math.max(0, (o.a.ms - prev.b.ms) / 60000); into[o.x.id] = { m: Math.round(m), approx: prev.guess }; sum += m; p.gapN++; if (prev.guess) p.gapApprox = true; }
      if (o.b && (!prev || o.b.ms > prev.b.ms)) prev = { b: o.b, guess: !!o.x.guess };
    });
    p.idleSum = Math.round(sum);
  }
  function gapHtml(g) { return g ? '<span class="gp' + (g.m >= GAP_BAD ? ' x' : g.m >= GAP_WARN ? ' w' : '') + '" title="' + esc(t('gapTip')) + '">' + (g.approx ? '≈' : '') + esc(durText(g.m)) + '</span>' : ''; }
  function idleSumText(p) { return p.gapN ? (p.gapApprox ? '≈' : '') + durText(p.idleSum) : ''; }
  function pickerView() {
    var tasks = S.people.tasks, v = S.visit || { todo: 0, done: 0, fail: 0 }, day = nowIn(S.wh ? S.wh.tz : 'America/New_York').date, by = {}, un = { name: '', split: [0, 0, 0], left: 0, leftOrders: 0, toRun: 0 };
    tasks.forEach(function (x) {
      var k = carrierKind(x.carrier), n = visitsOf(x);
      if (x.kind === 'un') { un.split[k]++; un.left++; un.leftOrders += x.orders; un.toRun += n; return; }
      var name = x.who || '?', p = by[name] || (by[name] = { name: name, split: [0, 0, 0], total: 0, done: 0, doneOrders: 0, picking: 0, pickingOrders: 0, left: 0, leftOrders: 0, ran: 0, toRun: 0, open: [], fin: [], first: null, last: null, lastGuess: false, idle: -2, idleSum: 0, gapN: 0, gapApprox: false, std: 0, act: 0, scN: 0, score: null });
      p.split[k]++; p.total++;
      var s0 = tm(x.start); if (s0 && s0.d === day && (!p.first || s0.key < p.first.key)) p.first = s0;   // first pick started today
      if (x.kind === 'dn') {
        p.done++; p.doneOrders += x.orders; p.ran += n; p.fin.push(x);
        var sm = scoreOf(x); if (sm) { p.std += sm.std; p.act += sm.act; p.scN++; }
        var e0 = x.guess ? tm(x.goneAt) : tm(x.end);
        if (e0 && (!p.last || e0.key > p.last.key)) { p.last = e0; p.lastGuess = !!x.guess; }
      }
      else { if (x.kind === 'pk') { p.picking++; p.pickingOrders += x.orders; } else { p.left++; p.leftOrders += x.orders; } p.toRun += n; p.open.push(x); }
    });
    var nowW = tm(Date.now()), GAP = {};
    Object.keys(by).forEach(function (k) { var p = by[k]; p.idle = p.picking ? -1 : p.last ? Math.max(0, Math.round((nowW.ms - p.last.ms) / 60000)) : -2; scoreSet(p); gapSet(p, GAP); });
    /* Column sort: click a header to sort by it, click again to reverse. The unassigned row always stays last. */
    var GET = {
      name: function (p) { return p.name.toLowerCase(); }, score: function (p) { return p.score == null ? -1 : p.score; }, idleSum: function (p) { return p.gapN ? p.idleSum : -1; }, total: function (p) { return p.total; }, first: function (p) { return p.first ? p.first.key : '9999'; },
      last: function (p) { return p.last ? p.last.key : ''; }, idle: function (p) { return p.idle; },
      fedex: function (p) { return p.split[0]; }, ups: function (p) { return p.split[1]; }, other: function (p) { return p.split[2]; },
      done: function (p) { return p.done; }, doneOrders: function (p) { return p.doneOrders; }, picking: function (p) { return p.picking; }, pickingOrders: function (p) { return p.pickingOrders; },
      left: function (p) { return p.left; }, leftOrders: function (p) { return p.leftOrders; }, ran: function (p) { return p.ran; }, toRun: function (p) { return p.toRun; }
    };
    var so = GET[S.pkSort.key] ? S.pkSort : { key: 'leftOrders', dir: -1 }, get = GET[so.key];
    var list = Object.keys(by).map(function (k) { return by[k]; }).sort(function (a, b) {
      var x = get(a), y = get(b), c = x < y ? -1 : x > y ? 1 : 0;
      return c * so.dir || (b.leftOrders + b.pickingOrders) - (a.leftOrders + a.pickingOrders) || b.doneOrders - a.doneOrders || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    });
    function sa(key) { return ' data-act="pk-sort" data-id="' + key + '" title="' + esc(t('sortTip')) + '"'; }
    function ar(key) { return so.key === key ? '<span class="ar">' + (so.dir > 0 ? '▲' : '▼') + '</span>' : ''; }
    function sc(key) { return 'sort' + (so.key === key ? ' on' : ''); }
    function sth(key, label, cls, more) { return '<th class="' + (cls ? cls + ' ' : '') + sc(key) + '"' + (more || '') + sa(key) + '>' + esc(label) + ar(key) + '</th>'; }
    function ssp(key, label) { return '<span class="' + sc(key) + '"' + sa(key) + '>' + esc(label) + ar(key) + '</span>'; }
    function sum(f) { return list.reduce(function (a, p) { return a + f(p); }, 0); }
    var whAll = scoreSet({ std: sum(function (p) { return p.std; }), act: sum(function (p) { return p.act; }), scN: sum(function (p) { return p.scN; }) });
    var busyN = list.filter(function (p) { return p.left + p.picking > 0; }).length, nowN = list.filter(function (p) { return p.picking > 0; }).length;
    var away = list.filter(function (p) { return p.idle > AWAY_MIN; }), here = list.filter(function (p) { return !(p.idle > AWAY_MIN); });
    var awayT = away.reduce(function (a, p) { return a + p.left; }, 0), awayO = away.reduce(function (a, p) { return a + p.leftOrders; }, 0);
    var awayHead = esc(t('awayHead', AWAY_MIN / 60)) + ' · ' + away.length + ' ' + esc(t('people')) + (awayT ? ' · <span class="hold2">' + esc(t('awayHold')) + ' ' + fmt(awayT) + ' ' + esc(t('tasks')) + ' / ' + fmt(awayO) + ' ' + esc(t('orders')) + '</span>' : '');
    var h = '<div class="kpis">' + kpi(t('pickersToday'), list.length + ' ' + esc(t('people')), '<b>' + esc(t('pickingNow')) + ' ' + nowN + ' ' + esc(t('people')) + '</b> · ' + esc(t('withWork')) + ' ' + busyN + ' ' + esc(t('people')) + (away.length ? ' · ' + esc(t('awayN')) + ' ' + away.length + ' ' + esc(t('people')) : '')) +
      kpi(t('doneToday'), fmt(sum(function (p) { return p.done; })) + ' ' + esc(t('tasks')), fmt(sum(function (p) { return p.doneOrders; })) + ' ' + esc(t('orders')) + ' · ' + esc(t('ran')) + ' ' + fmt(sum(function (p) { return p.ran; })) + ' ' + esc(t('visits')) + (whAll.score == null ? '' : ' · <b>' + esc(t('whScore', whAll.score)) + '</b>')) +
      kpi(t('assignedLeft'), fmt(sum(function (p) { return p.left + p.picking; })) + ' ' + esc(t('tasks')), fmt(sum(function (p) { return p.leftOrders + p.pickingOrders; })) + ' ' + esc(t('orders')) + ' · ' + esc(t('toRun')) + ' ' + fmt(sum(function (p) { return p.toRun; })) + ' ' + esc(t('visits')), 'act') +
      kpi(t('notAssigned'), fmt(un.left) + ' ' + esc(t('tasks')), fmt(un.leftOrders) + ' ' + esc(t('orders')), un.left ? 'bad' : '') + '</div>';
    if (v.todo && v.done < v.todo) h += '<div class="msg info">' + esc(t('visitLoading')) + ' ' + v.done + ' / ' + v.todo + '…</div>';
    else if (v.fail) h += '<div class="msg warnbox">' + esc(t('visitFail', v.fail)) + '</div>';
    h += oldWarn(S.people);
    var hk = h;   // KPIs and notices only: the phone layout continues from here
    function seg(a) {
      var tot = a[0] + a[1] + a[2] || 1, col = ['#6d28d9', '#9a6324', '#98a2b3'];
      return '<div class="seg">' + a.map(function (n, i) { return '<i style="width:' + n / tot * 100 + '%;background:' + col[i] + '"></i>'; }).join('') + '</div>';
    }
    var L = ' class="num gl"';
    /* Column groups, left to right: picking, still to pick, done today, location visits, by carrier (order requested 2026-11-28). */
    function gh(key) { return '<th colspan="2" class="gl ctr">' + esc(t(key)) + '</th>'; }
    h += '<div class="card"><div class="ch"><b>' + esc(t('eachPicker')) + '</b><span class="cnt">' + esc(t('pickerSub')) + '</span><span class="grow"></span><span class="muted">' + dot('#6d28d9') + 'FedEx　' + dot('#9a6324') + 'UPS　' + dot('#98a2b3') + esc(t('other')) + '</span></div>' +
      '<div class="scroll"><table><tr>' + sth('name', t('cPicker'), '', ' rowspan="2"') + sth('score', t('cScore'), 'num', ' rowspan="2"') + '<th class="num" rowspan="2" title="' + esc(t('scoreTip')) + '">' + esc(t('cStdAct')) + '</th>' + sth('first', t('cFirst'), 'num', ' rowspan="2"') + sth('last', t('cLast'), 'num', ' rowspan="2"') + sth('idle', t('cIdle'), 'num', ' rowspan="2"') + sth('idleSum', t('cIdleSum'), 'num', ' rowspan="2"') + sth('total', t('cClaimed'), 'num', ' rowspan="2"') + gh('cPicking') + gh('cLeft') + gh('cDone') + gh('cVisits') + gh('byCarrier') + '</tr>' +
      '<tr>' + sth('picking', t('cTask'), 'num gl') + sth('pickingOrders', t('cOrders'), 'num') + sth('left', t('cTask'), 'num gl') + sth('leftOrders', t('cOrders'), 'num') + sth('done', t('cTask'), 'num gl') + sth('doneOrders', t('cOrders'), 'num') +
      sth('ran', t('cRan'), 'num gl') + sth('toRun', t('cToRun'), 'num') + '<th class="gl">' + ssp('fedex', 'FedEx') + ' / ' + ssp('ups', 'UPS') + ' / ' + ssp('other', t('other')) + '</th><th></th></tr>';
    function z(n, b) { return n ? (b ? '<b>' + fmt(n) + '</b>' : fmt(n)) : '<span class="dim">·</span>'; }
    /* One task line under a picker: open tasks have no end time, awaiting ones no start time either. */
    function subRow(x) {
      var fin = x.kind === 'dn', dim = '<span class="dim">·</span>';
      return '<tr' + (fin ? ' class="fin"' : '') + '><td class="b">' + esc(x.code) + '</td><td>' + dot(carrierColor(x.carrier)) + esc(x.carrier + ' / ' + x.line) + cncChip(x) + '</td><td' + (x.guess ? ' title="' + esc(t('justDoneTip')) + '"' : '') + '>' + esc(stLabel(x)) + '</td><td class="tm">' + (gapHtml(GAP[x.id]) || dim) + '</td><td class="tm">' + (esc(tmText(x.start, day)) || dim) + '</td><td class="tm">' + (fin ? esc(tmText(x.end, day)) || dim : dim) +
        '</td><td class="tm' + (fin ? '' : ' sofar') + '"' + (fin ? '' : ' title="' + esc(t('soFarTip')) + '"') + '>' + (esc(usedText(x)) || dim) + '</td><td class="num tm mins">' + (fin ? stdMin(x).toFixed(1) + ' ' + esc(t('uMin')) : dim) + '</td><td class="num">' + x.orders + '</td><td class="num">' + x.skus + '</td><td class="num">' + (visitsOf(x) || '…') + '</td><td>' + esc(x.zone) + '</td><td>' + chip(x.cur) + (!fin && x.over ? ' <span class="why over">' + esc(t('overdue')) + '</span>' : '') + '</td></tr>';
    }
    /* The task(s) a picker is picking now, shown under his row without opening it (requested 2026-12-02). */
    function nowLine(x) {
      return '<div class="nl"><span class="nk">' + esc(t('cPicking')) + '</span><span class="code">' + esc(x.code) + '</span><span class="ln">' + dot(carrierColor(x.carrier)) + esc(x.carrier + ' / ' + x.line) + cncChip(x) + '</span>' +
        '<span class="tm">' + esc(t('cStart')) + ' ' + (esc(tmText(x.start, day)) || '—') + '</span><span class="tm sofar" title="' + esc(t('soFarTip')) + '">' + esc(usedText(x)) + '</span>' +
        '<span class="mu">' + x.orders + ' ' + esc(t('orders')) + ' · ' + x.skus + ' SKU · ' + esc(t('cVisits')) + ' ' + (visitsOf(x) || '…') + (x.zone ? ' · ' + esc(x.zone) : '') + '</span><span>' + chip(x.cur) + (x.over ? ' <span class="why over">' + esc(t('overdue')) + '</span>' : '') + '</span></div>';
    }
    here.concat(away).forEach(function (p, i) {
      var open = S.openPicker === p.name, now = !open && p.picking > 0, off = i >= here.length;
      if (off && i === here.length) h += '<tr class="awayh"><td colspan="18">' + awayHead + '</td></tr>';
      h += '<tr class="click' + (now ? ' hasnow' : '') + (off ? ' away' : '') + '" data-act="picker-open" data-id="' + esc(p.name) + '"><td class="b"><span class="tw">' + (open ? '▾' : '▸') + '</span><span class="sel" data-act="none">' + esc(p.name) + '</span><button class="cp" data-act="copy" data-id="' + esc(p.name) + '">' + esc(t('copy')) + '</button></td>' + scoreTds(p) + '<td class="num tm" title="' + esc(t('sinceTip')) + '">' + (p.first ? p.first.hm : '<span class="dim">·</span>') + '</td><td class="num tm" title="' + esc(t(p.lastGuess ? 'justDoneTip' : 'lastTip')) + '">' + (esc(pkLast(p, day)) || '<span class="dim">·</span>') +
        '</td><td class="num tm" title="' + esc(t('idleTip')) + '">' + (p.idle >= 0 ? '<b>' + esc(pkIdle(p)) + '</b>' : p.idle === -1 ? '<span class="dim">' + esc(t('idlePk')) + '</span>' : '<span class="dim">·</span>') + '</td><td class="num tm" title="' + esc(t('idleSumTip')) + '">' + (esc(idleSumText(p)) || '<span class="dim">·</span>') + '</td><td class="num b">' + p.total + '</td>' +
        '<td' + L + '>' + z(p.picking) + '</td><td class="num">' + z(p.pickingOrders) + '</td><td' + L + '>' + z(p.left, 1) + '</td><td class="num">' + z(p.leftOrders, 1) + '</td><td' + L + '>' + z(p.done) + '</td><td class="num">' + z(p.doneOrders) +
        '</td><td' + L + '>' + z(p.ran) + '</td><td class="num">' + z(p.toRun) + '</td><td class="gl">' + p.split.join(' / ') + '</td><td>' + seg(p.split) + '</td></tr>';
      if (now) h += '<tr class="nowr" data-act="picker-open" data-id="' + esc(p.name) + '"><td colspan="18">' + p.open.filter(function (x) { return x.kind === 'pk'; }).sort(openOrder).map(nowLine).join('') + '</td></tr>';
      if (open) h += '<tr><td colspan="18" class="sub"><table>' + '<tr><th>' + esc(t('cTask')) + '</th><th>' + esc(t('cLine')) + '</th><th>' + esc(t('cState')) + '</th><th title="' + esc(t('gapTip')) + '">' + esc(t('cGap')) + '</th><th>' + esc(t('cStart')) + '</th><th>' + esc(t('cEnd')) + '</th><th>' + esc(t('cUsed')) + '</th><th class="num" title="' + esc(t('stdTip')) + '">' + esc(t('cStd')) + '</th><th class="num">' + esc(t('cOrders')) + '</th><th class="num">' + esc(t('cSku')) + '</th><th class="num">' + esc(t('cVisits')) + '</th><th>' + esc(t('cZone')) + '</th><th></th></tr>' +
        p.open.sort(openOrder).map(subRow).join('') +
        (p.fin.length ? '<tr class="sec"><td colspan="13">' + esc(t('doneSec', p.fin.length)) + '</td></tr>' + p.fin.sort(finOrder).map(subRow).join('') : '') + '</table></td></tr>';
    });
    /* Footer: subtotal of the picker rows, then the unassigned row, then the total of the two (requested 2026-11-28). */
    var KEYS = ['total', 'picking', 'pickingOrders', 'left', 'leftOrders', 'done', 'doneOrders', 'ran', 'toRun'], st = { split: [0, 0, 0] }, gt = { split: [0, 0, 0] };
    KEYS.forEach(function (k) { st[k] = sum(function (p) { return p[k]; }); gt[k] = st[k] + (un[k] || 0); });
    [0, 1, 2].forEach(function (i) { st.split[i] = sum(function (p) { return p.split[i]; }); gt.split[i] = st.split[i] + un.split[i]; });
    if (PHONE) return hk + pickerPhone(list, un, st, gt, so, seg, day, { here: here, away: away, head: awayHead, gap: GAP });
    var idleAll = sum(function (p) { return p.idleSum; });
    function foot(label, o, cls) {
      return '<tr class="sum' + (cls || '') + '"><td class="b">' + esc(label) + '</td>' + scoreTds(whAll) + '<td></td><td></td><td></td><td class="num tm">' + (idleAll ? esc(durText(idleAll)) : '') + '</td><td class="num b">' + fmt(o.total) + '</td><td' + L + '>' + z(o.picking, 1) + '</td><td class="num">' + z(o.pickingOrders, 1) + '</td><td' + L + '>' + z(o.left, 1) + '</td><td class="num">' + z(o.leftOrders, 1) +
        '</td><td' + L + '>' + z(o.done, 1) + '</td><td class="num">' + z(o.doneOrders, 1) + '</td><td' + L + '>' + z(o.ran, 1) + '</td><td class="num">' + z(o.toRun, 1) + '</td><td class="gl">' + o.split.map(fmt).join(' / ') + '</td><td>' + seg(o.split) + '</td></tr>';
    }
    h += foot(t('subtotalRow').replace('{n}', list.length), st);
    h += '<tr class="sum"><td class="b">' + esc(t('unassignedRow')) + '</td><td></td><td></td><td></td><td></td><td></td><td></td><td class="num dim">—</td><td' + L + '><span class="dim">—</span></td><td class="num dim">—</td>' +
      '<td' + L + '>' + z(un.left, 1) + '</td><td class="num">' + z(un.leftOrders, 1) + '</td><td' + L + '><span class="dim">—</span></td><td class="num dim">—</td><td' + L + '><span class="dim">—</span></td><td class="num">' + z(un.toRun) +
      '</td><td class="gl">' + un.split.join(' / ') + '</td><td>' + seg(un.split) + '</td></tr>' + foot(t('totalRow'), gt, ' tot') + '</table></div><div class="note">' + esc(t('visitNote')) + ' ' + doneNote(S.people) + ' ' + esc(t('sinceNote')) + ' ' + esc(t('idleNote')) + ' ' + esc(t('gapNote')) + ' ' + esc(t('awayNote', AWAY_MIN / 60)) + ' ' + esc(t('scoreNote')) + '</div></div>';
    return h;
  }

  /* Phone layout of the picker tab: one card per picker; sorting by a drop-down instead of column headers. */
  var PK_SORTS = [['leftOrders', 'cLeft', 'cOrders'], ['score', 'cScore'], ['left', 'cLeft', 'cTask'], ['pickingOrders', 'cPicking', 'cOrders'], ['doneOrders', 'cDone', 'cOrders'], ['total', 'cClaimed'], ['first', 'cFirst'], ['idle', 'cIdle'], ['idleSum', 'cIdleSum'], ['last', 'cLast'], ['toRun', 'cVisits', 'cToRun'], ['ran', 'cVisits', 'cRan'], ['name', 'cPicker']];
  function pickerPhone(list, un, st, gt, so, seg, day, grp) {
    function trio(o, onlyLeft) {
      function cell(k, orders, tasks, on) { return '<div><div class="k">' + esc(t(k)) + '</div><div class="v">' + (on ? fmt(orders) : '—') + '</div><div class="s">' + (on ? fmt(tasks) + ' ' + esc(t('tasks')) : '&nbsp;') + '</div></div>'; }
      return '<div class="trio">' + cell('cPicking', o.pickingOrders, o.picking, !onlyLeft) + cell('cLeft', o.leftOrders, o.left, true) + cell('cDone', o.doneOrders, o.done, !onlyLeft) + '</div>';
    }
    function tail(o, onlyLeft) {
      return seg(o.split) + '<div class="mut">FedEx ' + fmt(o.split[0]) + ' · UPS ' + fmt(o.split[1]) + ' · ' + esc(t('other')) + ' ' + fmt(o.split[2]) + '</div>' +
        '<div class="mut">' + esc(t('cVisits')) + colon() + (onlyLeft ? '' : esc(t('cRan')) + ' ' + fmt(o.ran) + ' · ') + esc(t('cToRun')) + ' ' + fmt(o.toRun) + '</div>';
    }
    var h = '<div class="sortbar"><span>' + esc(t('sortBy')) + '</span><select data-bind="pk-key">' + PK_SORTS.map(function (o) {
      return '<option value="' + o[0] + '"' + (so.key === o[0] ? ' selected' : '') + '>' + esc(t(o[1]) + (o[2] ? ' · ' + t(o[2]) : '')) + '</option>';
    }).join('') + '</select><select data-bind="pk-dir"><option value="-1"' + (so.dir < 0 ? ' selected' : '') + '>' + esc(t('hiLo')) + '</option><option value="1"' + (so.dir > 0 ? ' selected' : '') + '>' + esc(t('loHi')) + '</option></select></div>';
    function otItem(x) {
      var fin = x.kind === 'dn', a = tmText(x.start, day), b = fin ? tmText(x.end, day) : '', u = usedText(x), g = gapHtml(grp.gap[x.id]);
      return '<div class="ot' + (fin ? ' fin' : '') + '"><div class="l1"><span class="code">' + esc(x.code) + '</span><span class="grow"></span><span class="cnt">' + x.orders + ' ' + esc(t('orders')) + ' · ' + x.skus + ' SKU</span></div>' +
        '<div class="l2">' + dot(carrierColor(x.carrier)) + esc(x.carrier + ' / ' + x.line) + cncChip(x) + ' · ' + esc(stLabel(x)) + (x.zone ? ' · ' + esc(x.zone) : '') + '</div>' +
        (g ? '<div class="l2 tm">' + esc(t('cGap')) + ' ' + g + '</div>' : '') +
        (a || b ? '<div class="l2 tm">' + esc(t('cStart')) + ' ' + esc(a || '—') + (fin ? ' → ' + esc(t('cEnd')) + ' ' + esc(b || '—') : '') + (u ? ' · ' + (fin ? esc(t('cUsed')) + ' ' : '') + '<b>' + esc(u) + '</b>' : '') + '</div>' : '') +
        '<div class="chg">' + chip(x.cur) + (!fin && x.over ? '<span class="why over">' + esc(t('overdue')) + '</span>' : '') + '<span class="cnt">' + esc(t('cVisits')) + ' ' + (visitsOf(x) || '…') + '</span></div></div>';
    }
    grp.here.concat(grp.away).forEach(function (p, i) {
      var open = S.openPicker === p.name, off = i >= grp.here.length;
      if (off && i === grp.here.length) h += '<div class="awayh">' + grp.head + '</div>';
      h += '<div class="card pc' + (off ? ' away' : '') + '"><div class="rh" data-act="picker-open" data-id="' + esc(p.name) + '"><span class="tw">' + (open ? '▾' : '▸') + '</span><span class="nm">' + esc(p.name) + '</span><span class="cnt">' + (p.first ? esc(t('cFirst')) + ' ' + p.first.hm + ' · ' : '') + p.total + ' ' + esc(t('taken')) + '</span><span class="grow"></span>' +
        '<button class="cp" data-act="copy" data-id="' + esc(p.name) + '">' + esc(t('copy')) + '</button></div>' + (p.last ? '<div class="mut lastl">' + esc(t('cLast')) + ' ' + esc(pkLast(p, day)) + (p.idle >= 0 ? ' · ' + esc(t('cIdle')) + ' <b>' + esc(pkIdle(p)) + '</b>' : p.idle === -1 ? ' · ' + esc(t('idlePk')) : '') + (p.gapN ? ' · ' + esc(t('cIdleSum')) + ' <b>' + esc(idleSumText(p)) + '</b>' : '') + '</div>' : '') + (p.score == null ? '' : '<div class="mut scl">' + esc(t('cScore')) + ' <b class="sc' + scoreCls(p) + '">' + p.score + '</b> · ' + esc(t('cStdAct')) + ' ' + fmt(Math.round(p.std)) + ' / ' + fmt(Math.round(p.act)) + '</div>') + trio(p) + tail(p) +
        (open ? p.open.sort(openOrder).map(otItem).join('') + (p.fin.length ? '<div class="sec">' + esc(t('doneSec', p.fin.length)) + '</div>' + p.fin.sort(finOrder).map(otItem).join('') : '') : p.open.filter(function (x) { return x.kind === 'pk'; }).sort(openOrder).map(otItem).join('')) + '</div>';
    });
    function sumCard(label, sub, o, cls, onlyLeft) { return '<div class="card pc' + (cls || '') + '"><div class="rh"><span class="nm">' + esc(label) + '</span><span class="cnt">' + sub + '</span></div>' + trio(o, onlyLeft) + tail(o, onlyLeft) + '</div>'; }
    h += sumCard(t('subtotalRow', list.length), fmt(st.total) + ' ' + esc(t('taken')), st) +
      sumCard(t('unassignedRow'), '', { pickingOrders: 0, picking: 0, leftOrders: un.leftOrders, left: un.left, doneOrders: 0, done: 0, split: un.split, ran: 0, toRun: un.toRun }, '', true) +
      sumCard(t('totalRow'), fmt(gt.total) + ' ' + esc(t('taken')), gt, ' tot');
    return h + '<div class="note">' + esc(t('visitNote')) + ' ' + doneNote(S.people) + ' ' + esc(t('sinceNote')) + ' ' + esc(t('idleNote')) + ' ' + esc(t('gapNote')) + ' ' + esc(t('awayNote', AWAY_MIN / 60)) + ' ' + esc(t('scoreNote')) + '</div>';
  }

  /* ---------- packer tab ----------
     Same shape as the picker tab, kept plain (2026-11-29): packing / still to pack / done today / by carrier per packer;
     opened: his pack tasks with carrier / line (+ C / NC), status, start, end, time used, orders, SKUs. */
  var PG_SORTS = [['doneOrders', 'cDone', 'cOrders'], ['done', 'cDone', 'cPackTask'], ['packingOrders', 'cPacking', 'cOrders'], ['leftOrders', 'stillPack', 'cOrders'], ['first', 'cFirst'], ['idle', 'cIdle'], ['last', 'cLast'], ['name', 'cPacker']];
  function packerView() {
    var tasks = S.packs.tasks, day = nowIn(S.wh ? S.wh.tz : 'America/New_York').date, by = {}, pick = {};
    var un = { name: '', split: [0, 0, 0], left: 0, leftOrders: 0, packing: 0, packingOrders: 0, done: 0, doneOrders: 0 };
    if (S.people) S.people.tasks.forEach(function (x) { pick[x.code] = x; });
    tasks.forEach(function (x) {
      if (!x.skus && pick[x.src]) x.skus = pick[x.src].skus;
      var k = carrierKind(x.carrier);
      if (x.kind === 'un') { un.split[k]++; un.left++; un.leftOrders += x.orders; return; }
      var name = x.who || '?', p = by[name] || (by[name] = { name: name, split: [0, 0, 0], done: 0, doneOrders: 0, packing: 0, packingOrders: 0, left: 0, leftOrders: 0, open: [], fin: [], first: null, last: null, lastGuess: false, idle: -2 });
      p.split[k]++;
      var s0 = tm(x.start); if (s0 && s0.d === day && (!p.first || s0.key < p.first.key)) p.first = s0;
      if (x.kind === 'dn') {
        p.done++; p.doneOrders += x.orders; p.fin.push(x);
        var e0 = x.guess ? tm(x.goneAt) : tm(x.end);
        if (e0 && (!p.last || e0.key > p.last.key)) { p.last = e0; p.lastGuess = !!x.guess; }
      }
      else { if (x.kind === 'pk') { p.packing++; p.packingOrders += x.orders; } else { p.left++; p.leftOrders += x.orders; } p.open.push(x); }
    });
    var nowW = tm(Date.now());
    Object.keys(by).forEach(function (k) { var p = by[k]; p.idle = p.packing ? -1 : p.last ? Math.max(0, Math.round((nowW.ms - p.last.ms) / 60000)) : -2; });
    var GET = {
      name: function (p) { return p.name.toLowerCase(); }, first: function (p) { return p.first ? p.first.key : '9999'; },
      last: function (p) { return p.last ? p.last.key : ''; }, idle: function (p) { return p.idle; },
      fedex: function (p) { return p.split[0]; }, ups: function (p) { return p.split[1]; }, other: function (p) { return p.split[2]; },
      done: function (p) { return p.done; }, doneOrders: function (p) { return p.doneOrders; }, packing: function (p) { return p.packing; }, packingOrders: function (p) { return p.packingOrders; },
      left: function (p) { return p.left; }, leftOrders: function (p) { return p.leftOrders; }
    };
    var so = GET[S.pgSort.key] ? S.pgSort : { key: 'doneOrders', dir: -1 }, get = GET[so.key];
    var list = Object.keys(by).map(function (k) { return by[k]; }).sort(function (a, b) {
      var x = get(a), y = get(b), c = x < y ? -1 : x > y ? 1 : 0;
      return c * so.dir || b.doneOrders - a.doneOrders || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    });
    function sa(key) { return ' data-act="pg-sort" data-id="' + key + '" title="' + esc(t('sortTip')) + '"'; }
    function ar(key) { return so.key === key ? '<span class="ar">' + (so.dir > 0 ? '▲' : '▼') + '</span>' : ''; }
    function sc(key) { return 'sort' + (so.key === key ? ' on' : ''); }
    function sth(key, label, cls, more) { return '<th class="' + (cls ? cls + ' ' : '') + sc(key) + '"' + (more || '') + sa(key) + '>' + esc(label) + ar(key) + '</th>'; }
    function ssp(key, label) { return '<span class="' + sc(key) + '"' + sa(key) + '>' + esc(label) + ar(key) + '</span>'; }
    function sum(f) { return list.reduce(function (a, p) { return a + f(p); }, 0); }
    function seg(a) {
      var tot = a[0] + a[1] + a[2] || 1, col = ['#6d28d9', '#9a6324', '#98a2b3'];
      return '<div class="seg">' + a.map(function (n, i) { return '<i style="width:' + n / tot * 100 + '%;background:' + col[i] + '"></i>'; }).join('') + '</div>';
    }
    var KEYS = ['packing', 'packingOrders', 'left', 'leftOrders', 'done', 'doneOrders'], gt = { split: [0, 0, 0] };
    KEYS.forEach(function (k) { gt[k] = sum(function (p) { return p[k]; }) + (un[k] || 0); });
    [0, 1, 2].forEach(function (i) { gt.split[i] = sum(function (p) { return p.split[i]; }) + un.split[i]; });
    var nowN = list.filter(function (p) { return p.packing > 0; }).length;
    var hk = '<div class="kpis k3">' + kpi(t('packersToday'), list.length + ' ' + esc(t('people')), '<b>' + esc(t('packingNow')) + ' ' + nowN + ' ' + esc(t('people')) + '</b>') +
      kpi(t('doneToday'), fmt(gt.done) + ' ' + esc(t('tasks')), fmt(gt.doneOrders) + ' ' + esc(t('orders'))) +
      kpi(t('stillPack'), fmt(gt.left) + ' ' + esc(t('tasks')), fmt(gt.leftOrders) + ' ' + esc(t('orders')), 'act') + '</div>';
    hk += oldWarn(S.packs);
    if (PHONE) return hk + packerPhone(list, un, gt, so, seg, day);
    var L = ' class="num gl"', dim = '<span class="dim">·</span>';
    function gh(key) { return '<th colspan="2" class="gl ctr">' + esc(t(key)) + '</th>'; }
    function z(n, b) { return n ? (b ? '<b>' + fmt(n) + '</b>' : fmt(n)) : dim; }
    function subRow(x) {
      var fin = x.kind === 'dn';
      return '<tr' + (fin ? ' class="fin"' : '') + '><td class="b">' + esc(x.code) + '</td><td>' + dot(carrierColor(x.carrier)) + esc(x.carrier + ' / ' + x.line) + cncChip(x) + '</td><td' + (x.guess ? ' title="' + esc(t('justDoneTip')) + '"' : '') + '>' + esc(stLabel(x)) +
        '</td><td class="tm">' + (esc(tmText(x.start, day)) || dim) + '</td><td class="tm">' + (fin ? esc(tmText(x.end, day)) || dim : dim) + '</td><td class="tm' + (fin ? '' : ' sofar') + '"' + (fin ? '' : ' title="' + esc(t('soFarTip')) + '"') + '>' + (esc(usedText(x)) || dim) +
        '</td><td class="num">' + x.orders + '</td><td class="num">' + (x.skus || dim) + '</td></tr>';
    }
    var h = hk + '<div class="card"><div class="ch"><b>' + esc(t('eachPacker')) + '</b><span class="cnt">' + esc(t('packerSub')) + '</span><span class="grow"></span><span class="muted">' + dot('#6d28d9') + 'FedEx　' + dot('#9a6324') + 'UPS　' + dot('#98a2b3') + esc(t('other')) + '</span></div>' +
      '<div class="scroll"><table><tr>' + sth('name', t('cPacker'), '', ' rowspan="2"') + sth('first', t('cFirst'), 'num', ' rowspan="2"') + sth('last', t('cLast'), 'num', ' rowspan="2"') + sth('idle', t('cIdle'), 'num', ' rowspan="2"') + gh('cPacking') + gh('stillPack') + gh('cDone') + gh('byCarrierP') + '</tr>' +
      '<tr>' + sth('packing', t('cPackTask'), 'num gl') + sth('packingOrders', t('cOrders'), 'num') + sth('left', t('cPackTask'), 'num gl') + sth('leftOrders', t('cOrders'), 'num') + sth('done', t('cPackTask'), 'num gl') + sth('doneOrders', t('cOrders'), 'num') +
      '<th class="gl">' + ssp('fedex', 'FedEx') + ' / ' + ssp('ups', 'UPS') + ' / ' + ssp('other', t('other')) + '</th><th></th></tr>';
    /* The task(s) a packer is packing now, shown under his row without opening it (same as the picker tab, 2026-12-02). */
    function nowLine(x) {
      return '<div class="nl"><span class="nk">' + esc(t('cPacking')) + '</span><span class="code">' + esc(x.code) + '</span><span class="ln">' + dot(carrierColor(x.carrier)) + esc(x.carrier + ' / ' + x.line) + cncChip(x) + '</span>' +
        '<span class="tm">' + esc(t('cStart')) + ' ' + (esc(tmText(x.start, day)) || '—') + '</span><span class="tm sofar" title="' + esc(t('soFarTip')) + '">' + esc(usedText(x)) + '</span>' +
        '<span class="mu">' + x.orders + ' ' + esc(t('orders')) + (x.skus ? ' · ' + x.skus + ' SKU' : '') + '</span></div>';
    }
    list.forEach(function (p) {
      var open = S.openPacker === p.name, now = !open && p.packing > 0;
      h += '<tr class="click' + (now ? ' hasnow' : '') + '" data-act="packer-open" data-id="' + esc(p.name) + '"><td class="b"><span class="tw">' + (open ? '▾' : '▸') + '</span><span class="sel" data-act="none">' + esc(p.name) + '</span><button class="cp" data-act="copy" data-id="' + esc(p.name) + '">' + esc(t('copy')) + '</button></td>' +
        '<td class="num tm" title="' + esc(t('firstTipP')) + '">' + (p.first ? p.first.hm : dim) + '</td><td class="num tm" title="' + esc(t(p.lastGuess ? 'justDoneTip' : 'lastTipP')) + '">' + (esc(pkLast(p, day)) || dim) +
        '</td><td class="num tm" title="' + esc(t('idleTipP')) + '">' + (p.idle >= 0 ? '<b>' + esc(pkIdle(p)) + '</b>' : p.idle === -1 ? '<span class="dim">' + esc(t('idlePg')) + '</span>' : dim) + '</td><td' + L + '>' + z(p.packing) + '</td><td class="num">' + z(p.packingOrders) + '</td><td' + L + '>' + z(p.left, 1) + '</td><td class="num">' + z(p.leftOrders, 1) +
        '</td><td' + L + '>' + z(p.done) + '</td><td class="num">' + z(p.doneOrders) + '</td><td class="gl">' + p.split.join(' / ') + '</td><td>' + seg(p.split) + '</td></tr>';
      if (now) h += '<tr class="nowr" data-act="packer-open" data-id="' + esc(p.name) + '"><td colspan="12">' + p.open.filter(function (x) { return x.kind === 'pk'; }).sort(openOrder).map(nowLine).join('') + '</td></tr>';
      if (open) h += '<tr><td colspan="12" class="sub"><table><tr><th>' + esc(t('cPackTask')) + '</th><th>' + esc(t('cLine')) + '</th><th>' + esc(t('cState')) + '</th><th>' + esc(t('cStart')) + '</th><th>' + esc(t('cEnd')) + '</th><th>' + esc(t('cUsed')) + '</th><th class="num">' + esc(t('cOrders')) + '</th><th class="num">' + esc(t('cSku')) + '</th></tr>' +
        p.open.sort(openOrder).map(subRow).join('') + (p.fin.length ? '<tr class="sec"><td colspan="8">' + esc(t('doneSec', p.fin.length)) + '</td></tr>' + p.fin.sort(finOrder).map(subRow).join('') : '') + '</table></td></tr>';
    });
    if (un.left) h += '<tr class="sum"><td class="b">' + esc(t('noPacker')) + '</td><td></td><td></td><td></td><td' + L + '><span class="dim">—</span></td><td class="num dim">—</td><td' + L + '>' + z(un.left, 1) + '</td><td class="num">' + z(un.leftOrders, 1) +
      '</td><td' + L + '><span class="dim">—</span></td><td class="num dim">—</td><td class="gl">' + un.split.join(' / ') + '</td><td>' + seg(un.split) + '</td></tr>';
    h += '<tr class="sum tot"><td class="b">' + esc(t('totalP')) + '</td><td></td><td></td><td></td><td' + L + '>' + z(gt.packing, 1) + '</td><td class="num">' + z(gt.packingOrders, 1) + '</td><td' + L + '>' + z(gt.left, 1) + '</td><td class="num">' + z(gt.leftOrders, 1) +
      '</td><td' + L + '>' + z(gt.done, 1) + '</td><td class="num">' + z(gt.doneOrders, 1) + '</td><td class="gl">' + gt.split.map(fmt).join(' / ') + '</td><td>' + seg(gt.split) + '</td></tr></table></div><div class="note">' + esc(t('packNote') + (S.packs.old && S.packs.old.n ? ' ' + t('oldN', S.packs.old.n) : '')) + ' ' + esc(t('idleNoteP')) + '</div></div>';
    return h;
  }
  /* Phone layout of the packer tab: one card per packer, like the picker tab. */
  function packerPhone(list, un, gt, so, seg, day) {
    function trio(o, onlyLeft) {
      function cell(k, orders, n, on) { return '<div><div class="k">' + esc(t(k)) + '</div><div class="v">' + (on ? fmt(orders) : '—') + '</div><div class="s">' + (on ? fmt(n) + ' ' + esc(t('tasks')) : '&nbsp;') + '</div></div>'; }
      return '<div class="trio">' + cell('cPacking', o.packingOrders, o.packing, !onlyLeft) + cell('stillPack', o.leftOrders, o.left, true) + cell('cDone', o.doneOrders, o.done, !onlyLeft) + '</div>';
    }
    function tail(o) { return seg(o.split) + '<div class="mut">FedEx ' + fmt(o.split[0]) + ' · UPS ' + fmt(o.split[1]) + ' · ' + esc(t('other')) + ' ' + fmt(o.split[2]) + '</div>'; }
    var h = '<div class="sortbar"><span>' + esc(t('sortBy')) + '</span><select data-bind="pg-key">' + PG_SORTS.map(function (o) {
      return '<option value="' + o[0] + '"' + (so.key === o[0] ? ' selected' : '') + '>' + esc(t(o[1]) + (o[2] ? ' · ' + t(o[2]) : '')) + '</option>';
    }).join('') + '</select><select data-bind="pg-dir"><option value="-1"' + (so.dir < 0 ? ' selected' : '') + '>' + esc(t('hiLo')) + '</option><option value="1"' + (so.dir > 0 ? ' selected' : '') + '>' + esc(t('loHi')) + '</option></select></div>';
    function otItem(x) {
      var fin = x.kind === 'dn', a = tmText(x.start, day), b = fin ? tmText(x.end, day) : '', u = usedText(x);
      return '<div class="ot' + (fin ? ' fin' : '') + '"><div class="l1"><span class="code">' + esc(x.code) + '</span><span class="grow"></span><span class="cnt">' + x.orders + ' ' + esc(t('orders')) + (x.skus ? ' · ' + x.skus + ' SKU' : '') + '</span></div>' +
        '<div class="l2">' + dot(carrierColor(x.carrier)) + esc(x.carrier + ' / ' + x.line) + cncChip(x) + ' · ' + esc(stLabel(x)) + '</div>' +
        (a || b ? '<div class="l2 tm">' + esc(t('cStart')) + ' ' + esc(a || '—') + (fin ? ' → ' + esc(t('cEnd')) + ' ' + esc(b || '—') : '') + (u ? ' · ' + (fin ? esc(t('cUsed')) + ' ' : '') + '<b>' + esc(u) + '</b>' : '') + '</div>' : '') + '</div>';
    }
    list.forEach(function (p) {
      var open = S.openPacker === p.name;
      h += '<div class="card pc"><div class="rh" data-act="packer-open" data-id="' + esc(p.name) + '"><span class="tw">' + (open ? '▾' : '▸') + '</span><span class="nm">' + esc(p.name) + '</span><span class="cnt">' + (p.first ? esc(t('cFirst')) + ' ' + p.first.hm : '') + '</span><span class="grow"></span>' +
        '<button class="cp" data-act="copy" data-id="' + esc(p.name) + '">' + esc(t('copy')) + '</button></div>' + (p.last ? '<div class="mut lastl">' + esc(t('cLast')) + ' ' + esc(pkLast(p, day)) + (p.idle >= 0 ? ' · ' + esc(t('cIdle')) + ' <b>' + esc(pkIdle(p)) + '</b>' : p.idle === -1 ? ' · ' + esc(t('idlePg')) : '') + '</div>' : '') + trio(p) + tail(p) +
        (open ? p.open.sort(openOrder).map(otItem).join('') + (p.fin.length ? '<div class="sec">' + esc(t('doneSec', p.fin.length)) + '</div>' + p.fin.sort(finOrder).map(otItem).join('') : '') : p.open.filter(function (x) { return x.kind === 'pk'; }).sort(openOrder).map(otItem).join('')) + '</div>';
    });
    if (un.left) h += '<div class="card pc"><div class="rh"><span class="nm">' + esc(t('noPacker')) + '</span></div>' + trio(un, true) + tail(un) + '</div>';
    h += '<div class="card pc tot"><div class="rh"><span class="nm">' + esc(t('totalP')) + '</span></div>' + trio(gt) + tail(gt) + '</div>';
    return h + '<div class="note">' + esc(t('packNote') + (S.packs.old && S.packs.old.n ? ' ' + t('oldN', S.packs.old.n) : '')) + ' ' + esc(t('idleNoteP')) + '</div>';
  }

  /* Per carrier and line: tasks and orders by state, and which pickers are on it. */
  function carrierView() {
    var tasks = S.people.tasks, lines = {}, carriers = {};
    function slot(map, key, label, carrier) { return map[key] || (map[key] = { key: key, label: label, carrier: carrier, un: 0, unO: 0, aw: 0, awO: 0, pk: 0, pkO: 0, dn: 0, dnO: 0, who: {} }); }
    tasks.forEach(function (x) {
      [slot(lines, x.carrier + ' / ' + x.line, x.carrier + ' / ' + x.line, x.carrier), slot(carriers, x.carrier, x.carrier, x.carrier)].forEach(function (g) {
        g[x.kind]++; g[x.kind + 'O'] += x.orders;
        if ((x.kind === 'aw' || x.kind === 'pk') && x.who) g.who[x.who] = (g.who[x.who] || 0) + 1;
      });
    });
    function heads(g) { return Object.keys(g.who).length; }
    function per(g) { var n = heads(g); return n ? Math.round((g.awO + g.pkO) / n) : null; }
    var cs = Object.keys(carriers).map(function (k) { return carriers[k]; }).sort(function (a, b) { return (b.awO + b.unO + b.dnO) - (a.awO + a.unO + a.dnO); });
    var ls = Object.keys(lines).map(function (k) { return lines[k]; });
    var loaded = ls.filter(function (g) { return g.awO + g.pkO > 0; }), worst = loaded.slice().sort(function (a, b) { return (per(b) == null ? 1e9 : per(b)) - (per(a) == null ? 1e9 : per(a)); })[0];
    var allHeads = {}, allOrders = 0;
    ls.forEach(function (g) { Object.keys(g.who).forEach(function (n) { allHeads[n] = 1; }); allOrders += g.awO + g.pkO; });
    var avg = Object.keys(allHeads).length ? allOrders / Object.keys(allHeads).length : 0;
    var h = '<div class="kpis">' + cs.slice(0, 2).map(function (g) {
      return kpi(g.label + ' ' + t('leftOf'), fmt(g.awO + g.pkO + g.unO) + ' ' + esc(t('orders')), fmt(g.aw + g.pk) + ' ' + esc(t('tasks')) + ' ' + esc(t('cAwait')) + ' · ' + fmt(g.un) + ' ' + esc(t('tasks')) + ' ' + esc(t('cUnassigned')) + ' · ' + heads(g) + ' ' + esc(t('people')) + ' ' + esc(t('inWork')));
    }).join('') + (worst ? kpi(t('fewest'), '<span class="mid">' + esc(worst.label) + '</span>', per(worst) == null ? esc(t('noOne')) : esc(t('perHead')) + ' ' + fmt(per(worst)) + ' ' + esc(t('orders')), 'bad') : '') +
      kpi(t('doneToday'), fmt(cs.reduce(function (a, g) { return a + g.dnO; }, 0)) + ' ' + esc(t('orders')), cs.map(function (g) { return esc(g.label) + ' ' + fmt(g.dnO); }).join(' · ')) + '</div>';
    /* Phone: one card per carrier, its lines open on a tap. */
    if (PHONE) {
      var cell = function (k, n, o) { return '<div><div class="k">' + esc(t(k)) + '</div><div class="v">' + (n ? fmt(o) : '·') + '</div><div class="s">' + (n ? n + ' ' + esc(t('tasks')) : '&nbsp;') + '</div></div>'; };
      var four = function (g) { return '<div class="trio four">' + cell('cUnassigned', g.un, g.unO) + cell('cAwait', g.aw, g.awO) + cell('cPicking', g.pk, g.pkO) + cell('cDone', g.dn, g.dnO) + '</div>'; };
      var who = function (g) {
        var n = heads(g), pp = per(g), names = Object.keys(g.who).sort(function (a, b) { return g.who[b] - g.who[a]; });
        return '<div class="mut">' + (n ? '<b>' + n + ' ' + esc(t('people')) + '</b> ' + esc(t('inWork')) + (pp != null ? ' · ' + esc(t('perHead')) + ' ' + fmt(pp) + ' ' + esc(t('orders')) : '') : (g.awO + g.pkO ? '<span class="bad">' + esc(t('noOne')) + '</span>' : '')) + '</div>' +
          (names.length ? '<div class="names">' + names.slice(0, 6).map(function (x) { return '<span class="why thin">' + esc(x) + ' ' + g.who[x] + '</span>'; }).join('') + (names.length > 6 ? '<span class="dim">… ' + esc(t('more', names.length - 6)) + '</span>' : '') + '</div>' : '');
      };
      cs.forEach(function (c) {
        var mine = ls.filter(function (g) { return g.carrier === c.carrier; }).sort(function (a, b) { return (b.awO + b.unO + b.dnO) - (a.awO + a.unO + a.dnO); });
        var multi = mine.length > 1 || (mine[0] && mine[0].label !== c.label), open = multi && S.openCarrier[c.label];
        h += '<div class="card pc"><div class="rh"' + (multi ? ' data-act="carrier-open" data-id="' + esc(c.label) + '"' : '') + '>' + (multi ? '<span class="tw">' + (open ? '▾' : '▸') + '</span>' : '') + '<span class="nm">' + dot(carrierColor(c.carrier)) + esc(c.label) + '</span><span class="grow"></span>' +
          '<span class="cnt">' + fmt(c.awO + c.pkO + c.unO) + ' ' + esc(t('orders')) + ' ' + esc(t('leftOf')) + '</span></div>' + four(c) + who(c) +
          (open ? mine.map(function (g) { return '<div class="ot"><div class="l1"><span class="code">' + esc(g.label.slice(c.label.length + 3)) + '</span></div>' + four(g) + who(g) + '</div>'; }).join('') : '') + '</div>';
      });
      return h + '<div class="note">' + esc(t('carrierNote')) + ' ' + doneNote(S.people) + '</div>';
    }
    function row(g, cls, label) {
      var n = heads(g), p = per(g), names = Object.keys(g.who).sort(function (a, b) { return g.who[b] - g.who[a]; });
      var hot = (p != null && avg && p > avg * 1.5) || (p == null && g.awO + g.pkO > 0);
      return '<tr class="' + cls + '"><td class="b">' + label + '</td><td class="num">' + (g.un ? g.un + ' / ' + fmt(g.unO) : '<span class="dim">·</span>') + '</td><td class="num b">' + (g.aw ? g.aw + ' / ' + fmt(g.awO) : '<span class="dim">·</span>') + '</td><td class="num">' + (g.pk ? g.pk + ' / ' + fmt(g.pkO) : '<span class="dim">·</span>') +
        '</td><td class="num">' + (g.dn ? g.dn + ' / ' + fmt(g.dnO) : '<span class="dim">·</span>') + '</td><td class="num b">' + (n ? n + ' ' + esc(t('people')) : (g.awO + g.pkO ? '<span class="bad">' + esc(t('noOne')) + '</span>' : '<span class="dim">·</span>')) + '</td><td class="num' + (hot ? ' b bad' : '') + '">' + (p == null ? '<span class="dim">·</span>' : fmt(p)) +
        '</td><td class="wrap">' + names.slice(0, 6).map(function (x) { return '<span class="why thin">' + esc(x) + ' ' + g.who[x] + '</span>'; }).join('') + (names.length > 6 ? '<span class="dim">… ' + esc(t('more', names.length - 6)) + '</span>' : '') + '</td></tr>';
    }
    h += '<div class="card"><div class="ch"><b>' + esc(t('carrierTitle')) + '</b><span class="cnt">' + esc(t('carrierSub')) + '</span></div><div class="scroll"><table><tr><th>' + esc(t('cLine')) + '</th><th class="num">' + esc(t('cUnassigned')) + '<br>' + esc(t('tasksOrders')) + '</th><th class="num">' + esc(t('cAwait')) + '<br>' + esc(t('tasksOrders')) +
      '</th><th class="num">' + esc(t('cPicking')) + '<br>' + esc(t('tasksOrders')) + '</th><th class="num">' + esc(t('cDone')) + '<br>' + esc(t('tasksOrders')) + '</th><th class="num">' + esc(t('cWorkers')) + '</th><th class="num">' + esc(t('cPerHead')) + '</th><th>' + esc(t('cWho')) + '</th></tr>';
    cs.forEach(function (c) {
      var mine = ls.filter(function (g) { return g.carrier === c.carrier; }).sort(function (a, b) { return (b.awO + b.unO + b.dnO) - (a.awO + a.unO + a.dnO); });
      h += row(c, 'grpc', dot(carrierColor(c.carrier)) + esc(c.label));
      if (mine.length > 1 || (mine[0] && mine[0].label !== c.label)) mine.forEach(function (g) { h += row(g, '', '<span class="ind">' + esc(g.label.slice(c.label.length + 3)) + '</span>'); });
    });
    return h + '</table></div><div class="note">' + esc(t('carrierNote')) + ' ' + doneNote(S.people) + '</div></div>';
  }

  function logWhen(e) { var d = new Date(e.t); return pad(d.getMonth() + 1) + '/' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()); }
  function logWhat(e) {
    if (e.type === 'wave') return esc(e.label + ' · ' + e.cond + ' · ' + fmt(e.orders) + ' ' + t('orders') + ' / ' + fmt(e.skus) + ' ' + t('skus'));
    var by = {};
    (e.items || []).forEach(function (it) { by[it.to] = (by[it.to] || 0) + 1; });
    return (e.items || []).length + ' ' + esc(t('tasks')) + colon() + LEVELS.filter(function (lv) { return by[lv]; }).map(function (lv) { return '→ ' + LNAME[lv] + ' ' + by[lv]; }).join(S.lang === 'zh' ? '、' : ', ');
  }
  function logRes(e) {
    if (e.err) return '<span class="bad">' + esc(t('failed')) + colon() + esc(e.err) + '</span>';
    if (e.type === 'wave') return e.res ? esc(e.res.code + ' · ' + t('waved') + ' ' + fmt(e.res.ok) + ' · ' + t('waveFail') + ' ' + fmt(e.res.fail) + ' · ' + t('lack') + ' ' + fmt(e.res.lack) + ' · ' + fmt(e.res.tasks) + ' ' + t('pickTasks')) : esc(t('waveUnknown'));
    var r = e.res || {}, n = (e.items || []).length;
    return (r.ok === n ? esc(t('allOk')) : esc(t('verified')) + ' ' + (r.ok || 0) + (r.mismatch ? ' · <span class="bad">' + esc(t('mismatch')) + ' ' + r.mismatch + '</span>' : '') + (r.gone ? ' · ' + esc(t('gone')) + ' ' + r.gone : '')) + (e.undone ? ' · ' + esc(t('undone')) : '');
  }
  function logView() {
    if (!S.log.length) return '<div class="empty">' + esc(t('logEmpty')) + '</div>';
    var op = { prio: t('opPrio'), undo: t('opUndo'), wave: t('opWave') };
    if (PHONE) return '<div class="card"><div class="ch"><b>' + esc(t('tabLog')) + '</b><span class="cnt">' + esc(t('logOnly')) + '</span></div>' + S.log.map(function (e) {
      return '<div class="row"><div class="rh"><span class="nm">' + esc(op[e.type] || e.type) + '</span><span class="grow"></span><span class="cnt">' + logWhen(e) + ' · ' + esc(e.wh) + '</span></div><div class="l2">' + logWhat(e) + '</div><div class="l2">' + logRes(e) + '</div></div>';
    }).join('') + '</div>';
    return '<div class="card"><div class="ch"><b>' + esc(t('tabLog')) + '</b><span class="cnt">' + esc(t('logOnly')) + '</span></div><div class="scroll"><table><tr><th>' + esc(t('cTime')) + '</th><th>' + esc(t('wh')) + '</th><th>' + esc(t('cOp')) + '</th><th>' + esc(t('cWhat')) + '</th><th>' + esc(t('cRes')) + '</th></tr>' +
      S.log.map(function (e) { return '<tr><td>' + logWhen(e) + '</td><td>' + esc(e.wh) + '</td><td>' + esc(op[e.type] || e.type) + '</td><td class="wrap">' + logWhat(e) + '</td><td class="wrap">' + logRes(e) + '</td></tr>'; }).join('') + '</table></div></div>';
  }
  function rulesDlg() {
    var r = S.rules;
    function row(label, name, val) { return '<label class="fld"><span>' + esc(label) + '</span><input type="text" data-rule="' + name + '" value="' + esc(val) + '"></label>'; }
    return '<h3>' + esc(t('rules')) + '</h3>' + row(t('sHot'), 'hotLines', r.hotLines.join(', ')) + row(t('sSingle'), 'singleSkuMax', r.singleSkuMax) +
      '<label class="ck fldck"><input type="checkbox" data-rule="thirdFirst"' + (r.thirdFirst ? ' checked' : '') + '> ' + esc(t('effOnly') + t('sThird')) + '</label>' +
      row(t('sQty'), 'waveQty', r.waveQty.join(', ')) + row(t('sSplit'), 'split', r.split.join(', ')) +
      '<div class="ft"><button class="btn" data-act="rules-reset">' + esc(t('reset')) + '</button><span class="grow"></span><button class="btn" data-act="dlg-close">' + esc(t('cancel')) + '</button><button class="btn pri" data-act="rules-save">' + esc(t('save')) + '</button></div>';
  }
  function saveRules() {
    function el(n) { return $dlg.querySelector('[data-rule="' + n + '"]'); }
    function val(n) { return el(n) ? el(n).value : ''; }
    function list(n) { return val(n).split(/[,，]/).map(function (s) { return s.trim(); }).filter(Boolean); }
    var old = S.rules.waveQty.join(',') + '|' + S.rules.split.join(',');
    S.rules = cleanRules({ strategy: S.rules.strategy, focus: S.rules.focus, ageTop: S.rules.ageTop, hotLines: list('hotLines'), singleSkuMax: val('singleSkuMax'), thirdFirst: !!(el('thirdFirst') && el('thirdFirst').checked), includeDown: S.rules.includeDown, waveQty: list('waveQty'), split: list('split') });
    savePrefs(); closeDlg(); S.unsel = {};
    /* wave thresholds and the C/NC split change what has to be counted, so the pool is read again next time */
    if (old !== S.rules.waveQty.join(',') + '|' + S.rules.split.join(',')) { S.wave = null; if (S.tab === 'wave') { refresh(); return; } }
    render();
  }

  /* Copy text to the clipboard and flash the button; falls back to execCommand when the async API is refused. */
  function copyText(text, btn) {
    function done(ok) {
      if (!btn) return;
      btn.textContent = t(ok ? 'copied' : 'copyFail'); btn.classList.add('ok');
      setTimeout(function () { if (btn.isConnected) { btn.textContent = t('copy'); btn.classList.remove('ok'); } }, 1500);
    }
    function legacy() {
      var ta = document.createElement('textarea'), ok = false;
      ta.value = text; ta.setAttribute('readonly', ''); ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
      document.body.appendChild(ta); ta.select();
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      document.body.removeChild(ta); done(ok);
    }
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(function () { done(true); }, legacy);
      else legacy();
    } catch (e) { legacy(); }
  }

  /* ---------- movable button ----------
     The button can be dragged anywhere; its place is kept on this computer as a fraction of the free width / height,
     so it stays on screen when the window is resized. Nothing saved = the default bottom-left corner. */
  var fabPos = readJson(FAB_KEY, null), fabDragAt = 0;
  function placeFab() {
    if (!fabPos || $fab.hidden) return;
    var w = $fab.offsetWidth, h = $fab.offsetHeight, vw = window.innerWidth, vh = window.innerHeight;
    if (!w || !h) return;
    $fab.style.left = Math.round(Math.max(0, Math.min(1, +fabPos.x || 0)) * Math.max(0, vw - w)) + 'px';
    $fab.style.top = Math.round(Math.max(0, Math.min(1, +fabPos.y || 0)) * Math.max(0, vh - h)) + 'px';
    $fab.style.bottom = 'auto';
  }
  (function () {
    var start = null, moved = false, SLOP = PHONE ? 24 : 6;
    $fab.addEventListener('pointerdown', function (e) {
      if (e.button) return;
      var r = $fab.getBoundingClientRect();
      start = { x: e.clientX, y: e.clientY, left: r.left, top: r.top, id: e.pointerId }; moved = false;
      try { $fab.setPointerCapture(e.pointerId); } catch (err) { /* older browsers */ }
    });
    $fab.addEventListener('pointermove', function (e) {
      if (!start || e.pointerId !== start.id) return;
      var dx = e.clientX - start.x, dy = e.clientY - start.y;
      if (!moved && Math.abs(dx) < SLOP && Math.abs(dy) < SLOP) return;
      moved = true; $fab.classList.add('drag');
      var w = $fab.offsetWidth, h = $fab.offsetHeight, fw = Math.max(1, window.innerWidth - w), fh = Math.max(1, window.innerHeight - h);
      fabPos = { x: Math.max(0, Math.min(fw, start.left + dx)) / fw, y: Math.max(0, Math.min(fh, start.top + dy)) / fh };
      placeFab(); e.preventDefault();
    });
    function end(e) {
      if (!start || e.pointerId !== start.id) return;
      start = null; $fab.classList.remove('drag');
      if (moved) { fabDragAt = Date.now(); writeJson(FAB_KEY, fabPos); }
    }
    $fab.addEventListener('pointerup', end);
    $fab.addEventListener('pointercancel', end);
    window.addEventListener('resize', placeFab);
  })();

  /* ---------- events ---------- */
  root.addEventListener('click', function (e) {
    if (e.target === $ov && !S.busy) { S.pending = null; closeDlg(); return; }
    var el = e.target.closest ? e.target.closest('[data-act]') : null;
    if (!el || el.disabled) return;
    var act = el.getAttribute('data-act'), id = el.getAttribute('data-id');
    if (act === 'open' && Date.now() - fabDragAt < 500) return;
    if (act === 'open') { S.open = true; phoneViewport(true); $panel.hidden = false; render(); if (!tabData(S.tab)) refresh(); }
    else if (act === 'close') { if (S.busy) return; S.open = false; $panel.hidden = true; Board.setActive(false); closeDlg(); phoneViewport(false); renderFab(); }
    else if (act === 'refresh') { S.notice = ''; refresh(); }
    else if (act === 'lang') { S.lang = S.lang === 'zh' ? 'en' : 'zh'; savePrefs(); Board.setLang(S.lang); render(); }
    else if (act === 'tab') {
      if (S.busy) return; S.tab = id; S.error = ''; S.notice = '';
      if (id === 'picker' && S.people && S.people.noVisits && S.wh) { S.people.noVisits = false; loadVisits(S.wh, nowIn(S.wh.tz).date); }   // was read for the packer tab, without the location details
      render();
      if (!tabData(id)) refresh();
    }
    else if (act === 'pk-sort') { S.pkSort = S.pkSort.key === id ? { key: id, dir: -S.pkSort.dir } : { key: id, dir: id === 'name' ? 1 : -1 }; savePrefs(); render(); }
    else if (act === 'copy') { copyText(id, el); }
    else if (act === 'picker-open') { S.openPicker = S.openPicker === id ? '' : id; render(); }
    else if (act === 'packer-open') { S.openPacker = S.openPacker === id ? '' : id; render(); }
    else if (act === 'pg-sort') { S.pgSort = S.pgSort.key === id ? { key: id, dir: -S.pgSort.dir } : { key: id, dir: id === 'name' || id === 'first' ? 1 : -1 }; savePrefs(); render(); }
    else if (act === 'carrier-open') { S.openCarrier[id] = !S.openCarrier[id]; render(); }
    else if (act === 'fold') { S.collapsed[id] = !S.collapsed[id]; render(); }
    else if (act === 'rest') { S.showRest = !S.showRest; render(); }
    else if (act === 'more') { S.more[id] = !S.more[id]; render(); }
    else if (act === 'rule-fold') { S.ruleOpen = !S.ruleOpen; render(); }
    else if (act === 'focus') {
      var fc = id === 'UPS' || id === 'FedEx' ? id : '';
      if (S.busy || S.loading || fc === focusOn()) return;
      S.rules.focus = fc; savePrefs(); S.unsel = {}; S.notice = ''; render();
    }
    else if (act === 'strat') {
      if (S.busy || S.loading || id === stratOn()) return;
      S.rules.strategy = id === 'efficiency' || id === 'age' ? id : 'overdue'; savePrefs(); S.unsel = {}; S.notice = '';
      /* "Overdue first" needs the due-today marks; they are missing when the data was read under the other strategy */
      if ((stratOn() === 'overdue' && S.prio && !S.prio.dl) || (stratOn() === 'age' && S.prio && !S.prio.age)) refresh(); else render();
    }
    else if (act === 'rules') { if (!S.busy) openDlg(rulesDlg()); }
    else if (act === 'rules-save') saveRules();
    else if (act === 'rules-reset') { S.rules = cleanRules(merge(DEFAULT_RULES, { includeDown: S.rules.includeDown, focus: S.rules.focus, ageTop: S.rules.ageTop })); openDlg(rulesDlg()); }
    else if (act === 'dlg-close') { S.pending = null; closeDlg(); }
    else if (VIEW_ONLY && /^(prio-ask|prio-go|undo|wave-ask|wave-go)$/.test(act)) return;
    else if (act === 'prio-ask') askPrio();
    else if (act === 'prio-go') goPrio();
    else if (act === 'undo') askUndo();
    else if (act === 'wave-ask') askWave(+id);
    else if (act === 'wave-go') goWave();
  });
  root.addEventListener('change', function (e) {
    var el = e.target, bind = el.getAttribute && el.getAttribute('data-bind'), id = el.getAttribute && el.getAttribute('data-id');
    if (bind === 'board-auto') { Board.setAuto(+el.value); }
    else if (bind === 'row') { if (el.checked) delete S.unsel[id]; else S.unsel[id] = 1; render(); }
    else if (bind === 'all') { groupsOf(changes()).forEach(function (g) { if (g.key === id) g.rows.forEach(function (c) { if (el.checked) delete S.unsel[c.task.id]; else S.unsel[c.task.id] = 1; }); }); render(); }
    else if (bind === 'age-top') { S.rules.ageTop = /^\d{4}-\d{2}-\d{2}$/.test(el.value) ? el.value : ''; savePrefs(); S.unsel = {}; S.notice = ''; render(); }
    else if (bind === 'down') { S.rules.includeDown = el.checked; savePrefs(); render(); }
    else if (bind === 'pk-key') { S.pkSort = { key: el.value, dir: el.value === 'name' ? 1 : S.pkSort.dir }; savePrefs(); render(); }
    else if (bind === 'pg-key') { S.pgSort = { key: el.value, dir: el.value === 'name' || el.value === 'first' ? 1 : -1 }; savePrefs(); render(); }
    else if (bind === 'pg-dir') { S.pgSort = { key: S.pgSort.key, dir: +el.value > 0 ? 1 : -1 }; savePrefs(); render(); }
    else if (bind === 'pk-dir') { S.pkSort = { key: S.pkSort.key, dir: +el.value > 0 ? 1 : -1 }; savePrefs(); render(); }
    else if (bind === 'tick') { var go = $dlg.querySelector('[data-act="wave-go"]'); if (go) go.disabled = !el.checked; }
  });
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape' || !S.open || S.busy) return;
    if (!$ov.hidden) { S.pending = null; closeDlg(); } else { S.open = false; $panel.hidden = true; Board.setActive(false); phoneViewport(false); renderFab(); }
  });
  setInterval(renderFab, 2000);
  /* Picker / packer / carrier tabs re-read by themselves, only while somebody can see them. */
  setInterval(function () {
    if (SUM_BUSY || !S.open || !isLive(S.tab) || S.busy || S.loading || !$ov.hidden || document.visibilityState !== 'visible' || !token()) return;
    var d = tabData(S.tab);
    if (d && Date.now() - d.at >= AUTO_MS * S.slow) refresh(true);
  }, 15000);
  renderFab();

  /* ---------- 2C Dashboard tab ----------
     The former "Lecangs WMS 2C Board" script, kept as a self-contained module. Read-only: it only asks for counts
       POST /api/outbound/order/2c/countGroupByStatus        order counts per status, with filters
       POST /api/dash/view/orderCompletion                   picked / packed / reviewed per hour today
       POST /api/dash/view/queryOutboundHourDimension        shipped per hour: today, yesterday, last week
     plus the warehouse, carrier and line lists. It re-reads on a timer only while its tab is showing. */
  function createBoard(lang0, hooks) {
    var PREF_KEY = 'wms2cBoard.prefs';
    var WIP_DAYS = 30;       // "in hand" = unshipped orders created in the last N days (the Parcel Order page's own default range)
    var OVERDUE_DAYS = 90;   // overdue orders are looked for further back; that query is cheap
    var POOL = 4;            // requests in flight at once
    var IDLE_EVERY = 5;      // carriers with nothing today are re-checked every Nth refresh

    /* Order statuses in process order, as WMS names them (OutboundB2COrderStatusEnum). */
    var STAGES = ['Create', 'Waving', 'Waved', 'Pick_Start', 'Pick_End', 'Package_Start', 'Package_End', 'Check_Start', 'Check_End'];
    var STAGE_TEXT = {
      en: { Create: 'Open', Waving: 'Waving', Waved: 'Waved', Pick_Start: 'Picking', Pick_End: 'Picked', Package_Start: 'Packing', Package_End: 'Packed', Check_Start: 'Reviewing', Check_End: 'Reviewed' },
      zh: { Create: '待汇波', Waving: '汇波中', Waved: '已汇波', Pick_Start: '拣货中', Pick_End: '已拣货', Package_Start: '打包中', Package_End: '已打包', Check_Start: '复核中', Check_End: '已复核' }
    };
    var TEXT = {
      en: {
        fab: '2C Board', title: 'Parcel Order Board', auto: 'Auto-refresh', off: 'Off', refresh: 'Refresh', close: 'Close', updated: 'Updated', nextIn: 'next refresh in', loading: 'Loading',
        whNote: 'follows the warehouse WMS is on', localTime: 'local time', shippedToday: 'Shipped today', dueToday: 'Due today', done: 'shipped', left: 'left', inHand: 'In hand',
        inHandSub: 'not shipped yet, all deadlines', inProcess: 'In process', inProcessSub: 'waved through reviewed', overdue: 'Overdue', overdueSub: 'past deadline, not shipped',
        thisHour: 'Reviewed this hour', pace: 'pace', soFar: 'so far', stages: 'Orders in hand by stage', stagesSub: 'where every unshipped order is right now, per carrier',
        carrier: 'Carrier', line: 'Line', total: 'Total', byCarrier: 'Completion by carrier', byCarrierSub: 'orders whose deadline is today · click a carrier to see its lines',
        dueTotal: 'Due today', dueDone: 'Shipped', dueLeft: 'Left', completion: 'Completion', backlog: 'In hand', picked: 'Picked', packed: 'Packed', reviewed: 'Reviewed', today: 'today',
        hourly: 'Work per hour', hourlySub: 'orders picked, packed and reviewed in each hour today', all: 'All carriers', received: 'Received (due today)', shipYesterday: 'Shipped yesterday',
        shipLastWeek: 'Shipped same day last week', shipToday: 'Shipped today', partial: 'now', error: 'Error', shipS: 'Shipped', yestS: 'Yest.', noLines: 'No orders on any line today.', linesLoading: 'Loading lines',
        signIn: 'Not signed in, or the session ended. Sign in to WMS, then press Refresh.', whChanged: 'WMS switched warehouse, so the board reloaded for', hour: 'Hour',
        idle: 'Carriers with no orders today are hidden.', noData: 'No parcel orders in hand or shipped today.'
      },
      zh: {
        fab: '2C 看板', title: '2C 订单看板', auto: '自动刷新', off: '关闭', refresh: '刷新', close: '关闭', updated: '更新于', nextIn: '下次刷新', loading: '加载中',
        whNote: '跟随 WMS 当前所在仓库', localTime: '当地时间', shippedToday: '今日已出库', dueToday: '今日截单', done: '已出库', left: '未出', inHand: '在手订单',
        inHandSub: '所有还没出库的单，不分截单日', inProcess: '作业中', inProcessSub: '已汇波到已复核之间', overdue: '已超时', overdueSub: '过了截单时间还没出库',
        thisHour: '本小时复核', pace: '按此速度', soFar: '截至目前', stages: '各作业阶段在手单量', stagesSub: '每一张未出库订单现在停在哪个阶段，按快递分',
        carrier: '快递', line: '线路', total: '合计', byCarrier: '各快递完成情况', byCarrierSub: '截单日是今天的订单 · 点击某个快递查看它的各条线路',
        dueTotal: '今日截单', dueDone: '已出库', dueLeft: '未出', completion: '完成率', backlog: '在手', picked: '拣货', packed: '打包', reviewed: '复核', today: '今日',
        hourly: '每小时作业量', hourlySub: '今天每个小时完成拣货、打包、复核的订单数', all: '全部快递', received: '接单（今日截单）', shipYesterday: '昨天出库',
        shipLastWeek: '上周同日出库', shipToday: '今日出库', partial: '进行中', error: '异常', shipS: '出库', yestS: '昨天', noLines: '今天各条线路都没有订单。', linesLoading: '正在加载线路',
        signIn: '未登录或会话已失效。请先登录 WMS，再点刷新。', whChanged: 'WMS 切换了仓库，看板已按新仓库重新加载：', hour: '小时',
        idle: '今天没有订单的快递不显示。', noData: '今天没有在手或已出库的 2C 订单。'
      }
    };

    var prefs = readPrefs();
    var S = {
      open: false, lang: lang0 || 'en', refreshSec: prefs.refreshSec == null ? 60 : prefs.refreshSec,
      wh: null, carriers: [], all: null, hourShip: null, sel: '', expanded: {}, lines: {}, loading: false, progress: '', error: '', notice: '',
      updatedAt: null, nextAt: 0, seq: 0, loads: 0, authLost: false
    };

    function t(k) { return (TEXT[S.lang] && TEXT[S.lang][k]) || TEXT.en[k] || k; }
    function stageName(k) { return (STAGE_TEXT[S.lang] || STAGE_TEXT.en)[k] || k; }
    function readPrefs() { try { return JSON.parse(localStorage.getItem(PREF_KEY) || '{}') || {}; } catch (e) { return {}; } }
    function savePrefs() { try { localStorage.setItem(PREF_KEY, JSON.stringify({ lang: S.lang, refreshSec: S.refreshSec })); } catch (e) { /* private mode */ } }
    function esc(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
    function fmt(n) { return Number(n || 0).toLocaleString('en-US'); }
    function pct(a, b) { return b ? (a / b * 100).toFixed(1) + '%' : '—'; }
    function pad(n) { return (n < 10 ? '0' : '') + n; }
    function nowIn(tz) {
      try {
        var parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
        var o = {}; parts.forEach(function (p) { o[p.type] = p.value; });
        return { date: o.year + '-' + o.month + '-' + o.day, hour: (+o.hour) % 24, minute: +o.minute };
      } catch (e) {
        var d = new Date();
        return { date: d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()), hour: d.getHours(), minute: d.getMinutes() };
      }
    }
    function shiftDate(s, n) { var d = new Date(s + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
    function carrierColor(name, i) {
      if (/fedex/i.test(name)) return '#6d28d9';
      if (/roadie/i.test(name)) return '#0e9384';
      if (/ups/i.test(name)) return '#9a6324';
      if (/usps/i.test(name)) return '#2563eb';
      if (/amazon|amxl/i.test(name)) return '#f79009';
      return ['#2f6bff', '#d444f1', '#0ea5e9', '#475467', '#12b76a'][i % 5];
    }

    /* ---------- API (read-only) ---------- */
    function token() { var m = document.cookie.match(/(?:^|;\s*)lb_token=([^;]+)/); return m ? decodeURIComponent(m[1]) : ''; }
    function api(method, url, body) {
      var tok = token();
      if (!tok) { S.authLost = true; return Promise.reject(new Error(t('signIn'))); }
      return fetch(url, {
        method: method, credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: tok, 'Accept-Language': 'en-US' },
        body: body ? JSON.stringify(body) : undefined
      }).then(function (r) {
        if (r.status === 401 || r.status === 403) { S.authLost = true; throw new Error(t('signIn')); }
        return r.json().catch(function () { throw new Error('HTTP ' + r.status); });
      }).then(function (j) {
        if (!j || j.success === false) {
          var msg = (j && (j.errorMsg || j.message)) || 'Request failed';
          if (j && /401|token|login|unauthor/i.test(String(j.errorCode || '') + ' ' + msg)) { S.authLost = true; msg = t('signIn'); }
          throw new Error(String(msg).replace(/<traceId.*$/, '').trim());
        }
        return j.data;
      });
    }
    /* Order counts per status for a filter; returns { Create: n, Waved: n, …, Complete: n }. */
    function countByStatus(filter) {
      return api('POST', '/api/outbound/order/2c/countGroupByStatus', filter).then(function (list) {
        var o = {}; (list || []).forEach(function (x) { o[x.key] = +x.value || 0; });
        return o;
      });
    }
    function pool(tasks, n, onStep) {
      return new Promise(function (resolve) {
        var i = 0, active = 0, done = 0;
        function next() {
          if (done === tasks.length) return resolve();
          while (active < n && i < tasks.length) {
            active++;
            tasks[i++]().then(null, function () { /* each task records its own error */ }).then(function () { active--; done++; if (onStep) onStep(done, tasks.length); next(); });
          }
        }
        next();
      });
    }
    function sumStages(o) { var n = 0; STAGES.forEach(function (k) { n += (o && o[k]) || 0; }); return n; }

    /* Everything shown for one scope (the whole warehouse, a carrier, or a line): five counts and, for
     * the warehouse and for carriers, the hourly series.
     *   wip      orders created in the last WIP_DAYS days, per status: the unshipped ones are "in hand"
   *            (same range as the Parcel Order page, so the stage counts equal its status tabs)
     *   shipped  orders whose ship time is today
     *   due      orders whose deadline is today, per status
     *   overdue  unshipped orders flagged as past their deadline */
    function loadScope(e, filter, day, withHourly, light) {
      var from = shiftDate(day, -WIP_DAYS) + ' 00:00:00', fromOverdue = shiftDate(day, -OVERDUE_DAYS) + ' 00:00:00', dayStart = day + ' 00:00:00', dayEnd = day + ' 23:59:59';
      function f(extra) { var o = {}; Object.keys(filter).forEach(function (k) { o[k] = filter[k]; }); Object.keys(extra).forEach(function (k) { o[k] = extra[k]; }); return o; }
      var tasks = [
        function () { return countByStatus(f({ createStartTime: from, createEndTime: dayEnd })).then(function (o) { e.wip = o; }); },
        function () { return countByStatus(f({ stockOutStartTime: dayStart, stockOutEndTime: dayEnd })).then(function (o) { e.shipped = o.Complete || 0; }); }
      ];
      if (!light) {
        tasks.push(function () { return countByStatus(f({ startTime: dayStart, endTime: dayEnd })).then(function (o) { e.due = o; }); });
        tasks.push(function () { return countByStatus(f({ createStartTime: fromOverdue, createEndTime: dayEnd, isTimeOut: 1 })).then(function (o) { e.overdue = sumStages(o); }); });
        if (withHourly) tasks.push(function () {
          return api('POST', '/api/dash/view/orderCompletion', filter.wmsCarrierId ? { carrierId: filter.wmsCarrierId } : {}).then(function (list) {
            e.hours = (list || []).slice(0, 24).map(function (x) { return { pick: Math.max(0, +x.pickOrders || 0), pack: Math.max(0, +x.packedOrders || 0), check: Math.max(0, +x.checkOrders || 0), recv: Math.max(0, +x.dueTodayOrders || 0) }; });
          });
        });
      }
      return tasks.map(function (task) { return function () { return task().then(null, function (err) { e.error = (err && err.message) || String(err); throw err; }); }; });
    }
    function blank(extra) {
      var e = { wip: {}, shipped: 0, due: {}, overdue: 0, hours: [], error: '' };
      Object.keys(extra || {}).forEach(function (k) { e[k] = extra[k]; });
      return e;
    }
    function inHand(e) { return sumStages(e.wip); }
    function dueLeft(e) { return sumStages(e.due); }
    function dueDone(e) { return (e.due && e.due.Complete) || 0; }
    function isActive(e) { return inHand(e) + e.shipped + dueLeft(e) + dueDone(e) > 0; }

    function reload() {
      var seq = ++S.seq;
      S.loading = true; S.error = ''; S.progress = '';
      renderStatus();
      if (!S.all) renderBody();
      api('GET', '/api/warehouse/get').then(function (w) {
        if (seq !== S.seq) return;
        var wh = { id: String(w.id), code: w.code || w.name || '', tz: w.warehouseTimeZone || w.timezone || 'America/New_York' };
        if (S.wh && S.wh.id !== wh.id) { S.notice = t('whChanged') + ' ' + wh.code; S.all = null; S.carriers = []; S.lines = {}; S.expanded = {}; S.sel = ''; S.loads = 0; renderBody(); }
        else if (S.wh) S.notice = '';
        S.wh = wh; renderHeader();
        return (S.carriers.length ? Promise.resolve(null) : api('GET', '/api/wmsCarrier/getWmsCarrierList?onlyDefault=false')).then(function (list) {
          if (seq !== S.seq) return;
          if (list) S.carriers = list.map(function (c, i) { return blank({ id: String(c.id), name: c.name, color: carrierColor(c.name, i), seen: false }); });
          var day = nowIn(wh.tz).date, all = S.all || blank({}), tasks = [], round = S.loads++;
          tasks = tasks.concat(loadScope(all, {}, day, true, false));
          tasks.push(function () {
            return api('POST', '/api/dash/view/queryOutboundHourDimension', {}).then(function (d) {
              var o = (d && d.outBound) || {};
              /* WMS sends -1 for hours that have not happened yet: treat anything below zero as no data */
              function nums(a) { return (a || []).slice(0, 24).map(function (x) { return Math.max(0, +x.num || 0); }); }
              S.hourShip = { today: nums(o.today), yesterday: nums(o.yesterday), lastWeek: nums(o.lastWeekOfThisDay) };
            });
          });
          /* Carriers that had nothing last time only get the two cheap counts, and only every few rounds. */
          S.carriers.forEach(function (c) {
            var idle = c.seen && !isActive(c);
            if (idle && round % IDLE_EVERY !== 0) return;
            tasks = tasks.concat(loadScope(c, { wmsCarrierId: c.id }, day, true, idle));
          });
          return pool(tasks, POOL, function (n, total) { if (seq === S.seq) { S.progress = n + ' / ' + total; renderStatus(); } }).then(function () {
            if (seq !== S.seq) return;
            /* A carrier first seen as active on a light pass is completed right away. */
            var more = [];
            S.carriers.forEach(function (c) { if (!c.seen && isActive(c) && !c.hours.length) more = more.concat(loadScope(c, { wmsCarrierId: c.id }, day, true, false)); c.seen = true; });
            return pool(more, POOL).then(function () {
              if (seq !== S.seq) return;
              S.all = all; S.day = day;
              var open = Object.keys(S.expanded).filter(function (id) { return S.expanded[id]; });
              return pool(open.map(function (id) { return function () { return loadLines(id, day); }; }), 1);
            });
          });
        });
      }).then(null, function (e) {
        if (seq !== S.seq) return;
        S.error = (e && e.message) || String(e);
      }).then(function () {
        if (seq !== S.seq) return;
        S.loading = false; S.progress = ''; S.updatedAt = new Date(); S.nextAt = Date.now() + S.refreshSec * 1000;
        renderHeader(); renderBody();
      });
    }
    /* Lines of one carrier: leaf nodes of the directs tree, each with the two cheap counts and the due-today count. */
    function loadLines(carrierId, day) {
      return api('GET', '/api/wmsCarrier/getDirectsCascader/' + encodeURIComponent(carrierId)).then(function (tree) {
        var leaves = [];
        (function walk(nodes, path) {
          (nodes || []).forEach(function (n) {
            if (String(n.id) === '0') return;
            var name = path ? path + ' › ' + n.name : n.name;
            if (n.children && n.children.length) walk(n.children, n.name); else leaves.push(blank({ id: String(n.id), name: name }));
          });
        })(tree, '');
        var tasks = [];
        leaves.forEach(function (ln) {
          var all = loadScope(ln, { wmsCarrierId: carrierId, lineId: ln.id }, day, false, false);
          tasks = tasks.concat(all.slice(0, 3));   // in hand, shipped today, due today
        });
        return pool(tasks, POOL).then(function () { S.lines[carrierId] = leaves; });
      }).then(null, function (e) { S.lines[carrierId] = { error: (e && e.message) || String(e) }; });
    }

    /* ---------- DOM: the board lives in its own shadow root so its styles stay apart from the assistant's ---------- */
    var host = document.createElement('div');
    host.style.cssText = 'display:block;height:100%';
    var root = host.attachShadow({ mode: 'open' });
    root.innerHTML = '<style>' + css() + '</style><div class="panel' + (PHONE ? ' ph' : '') + '"><div class="body"></div></div>';
    var $body = root.querySelector('.body');

    function renderHeader() { hooks.header(); }
    function autoOn() { return S.open && S.refreshSec > 0 && !document.hidden && !S.authLost; }
    /* Text for the shared header: warehouse clock, when the board was last read and when it reads again. */
    function statusHtml() {
      var parts = [];
      if (S.wh) { var now = nowIn(S.wh.tz); parts.push(pad(now.hour) + ':' + pad(now.minute) + ' ' + t('localTime')); }
      if (S.loading && !S.all) parts.push(t('loading') + (S.progress ? ' ' + S.progress : '') + '…');
      else if (S.updatedAt) {
        parts.push(t('updated') + ' ' + pad(S.updatedAt.getHours()) + ':' + pad(S.updatedAt.getMinutes()) + ':' + pad(S.updatedAt.getSeconds()));
        if (S.loading) parts.push(t('loading') + '…');
        else if (autoOn()) parts.push(t('nextIn') + ' ' + Math.max(0, Math.ceil((S.nextAt - Date.now()) / 1000)) + 's');
      }
      return esc(parts.join(' · ')) + (S.error && S.all ? ' <b style="color:#d92d20">' + esc(S.error) + '</b>' : '');
    }
    function renderStatus() { hooks.status(); }
    function active() { return S.carriers.filter(isActive).sort(function (a, b) { return (b.shipped + inHand(b)) - (a.shipped + inHand(a)); }); }
    function renderBody() {
      if (!S.all) { $body.innerHTML = S.error ? '<div class="msg bad">' + esc(S.error) + '</div>' : '<div class="msg">' + esc(t('loading')) + (S.progress ? ' ' + esc(S.progress) : '') + '…</div>'; return; }
      var a = S.all, list = active();
      $body.innerHTML = (S.notice ? '<div class="notice">' + esc(S.notice) + '</div>' : '') + kpis(a) +
        (isActive(a) ? (PHONE ? hourlyCardM(a, list) + stageCardM(a, list) + carrierCardM(a, list) : hourlyCard(a, list) + '<div class="duo">' + stageCard(a, list) + carrierCard(a, list) + '</div>') : '<div class="msg">' + esc(t('noData')) + '</div>');
    }
    function kpi(label, value, sub, cls) {
      return '<div class="kpi' + (cls ? ' ' + cls : '') + '"><div class="k">' + esc(label) + '</div><div class="v">' + value + '</div><div class="s">' + (sub || '&nbsp;') + '</div></div>';
    }
    function kpis(a) {
      var now = nowIn(S.wh.tz), h = a.hours[now.hour] || { check: 0 }, pace = now.minute >= 10 ? Math.round(h.check / (now.minute / 60)) : null;
      var done = dueDone(a), left = dueLeft(a), hand = inHand(a), proc = hand - ((a.wip && a.wip.Create) || 0);
      return '<div class="kpis">' +
        kpi(t('shippedToday'), fmt(a.shipped), '', 'ok') +
        kpi(t('dueToday'), pct(done, done + left), '<b>' + fmt(done) + '</b> ' + esc(t('done')) + ' · <b>' + fmt(left) + '</b> ' + esc(t('left')), left ? 'warn' : 'good') +
        kpi(t('inHand'), fmt(hand), esc(t('inHandSub'))) +
        kpi(t('inProcess'), fmt(proc), esc(t('inProcessSub'))) +
        kpi(t('overdue'), fmt(a.overdue), esc(t('overdueSub')), a.overdue ? 'bad' : '') +
        kpi(t('thisHour') + ' ' + pad(now.hour) + ':00', fmt(h.check), pace ? esc(t('pace')) + ' ≈ <b>' + fmt(pace) + '</b>/h' : esc(t('soFar'))) +
        '</div>';
    }
    function card(title, sub, inner, extra) {
      return '<section class="card"><div class="ch"><b>' + esc(title) + '</b><span>' + esc(sub || '') + '</span>' + (extra || '') + '</div>' + inner + '</section>';
    }
    function dot(color) { return '<i class="cd" style="background:' + color + '"></i>'; }
    var STAGE_COLOR = { Create: '#c3c9d4', Waving: '#b9ccff', Waved: '#9db8ff', Pick_Start: '#7da2ff', Pick_End: '#5a88ff', Package_Start: '#2f6bff', Package_End: '#1f58e6', Check_Start: '#12b76a', Check_End: '#0e9384' };

    /* Stage pipeline: one segmented bar for the warehouse, then a carrier x stage table. */
    function stageCard(a, list) {
      var hand = inHand(a), bar = '', head = '', rows = '', max = 1;
      STAGES.forEach(function (k) {
        var v = (a.wip && a.wip[k]) || 0;
        if (v) bar += '<i style="flex:' + v + ';background:' + STAGE_COLOR[k] + '" title="' + esc(stageName(k)) + ' ' + v + '"><span>' + esc(stageName(k)) + ' ' + fmt(v) + '</span></i>';
        head += '<th class="num">' + dot(STAGE_COLOR[k]) + esc(stageName(k)) + '</th>';
      });
      list.forEach(function (c) { STAGES.forEach(function (k) { if (k !== 'Create') max = Math.max(max, (c.wip && c.wip[k]) || 0); }); });
      function cells(e, heat) {
        var s = '';
        STAGES.forEach(function (k) {
          var v = (e.wip && e.wip[k]) || 0, al = heat && v && k !== 'Create' ? 0.1 + v / max * 0.7 : 0;
          s += '<td class="num"' + (al ? ' style="background:rgba(47,107,255,' + al.toFixed(2) + ');color:' + (al > 0.55 ? '#fff' : 'inherit') + '"' : '') + '>' + (v ? fmt(v) : '<span class="zero">·</span>') + '</td>';
        });
        return s;
      }
      list.forEach(function (c) {
        rows += '<tr><td class="b nowrap">' + dot(c.color) + esc(c.name) + '</td><td class="num b">' + fmt(inHand(c)) + '</td>' + cells(c, true) +
          '<td class="num ok">' + fmt(c.shipped) + '</td><td class="num' + ((c.wip && c.wip.Error) ? ' badtx' : '') + '">' + fmt((c.wip && c.wip.Error) || 0) + '</td></tr>';
      });
      rows += '<tr class="sum"><td class="b">' + esc(t('total')) + '</td><td class="num b">' + fmt(hand) + '</td>' + cells(a, false) +
        '<td class="num b ok">' + fmt(a.shipped) + '</td><td class="num' + ((a.wip && a.wip.Error) ? ' badtx' : '') + '">' + fmt((a.wip && a.wip.Error) || 0) + '</td></tr>';
      var th = '<tr><th>' + esc(t('carrier')) + '</th><th class="num">' + esc(t('inHand')) + '</th>' + head + '<th class="num">' + esc(t('shippedToday')) + '</th><th class="num">' + esc(t('error')) + '</th></tr>';
      return card(t('stages'), t('stagesSub'), (hand ? '<div class="pipe">' + bar + '</div>' : '') + '<div class="scroll"><table class="tb">' + th + rows + '</table></div>');
    }

    /* Completion of today's deadline per carrier; a carrier row opens its lines. */
    function compBar(done, left) {
      var total = done + left, p = total ? done / total * 100 : 0;
      return '<div class="hb"><i style="width:' + p + '%;background:' + (left ? '#2f6bff' : '#12b76a') + '"></i></div>';
    }
    function carrierCard(a, list) {
      var rows = '';
      function sums(e) { var s = { pick: 0, pack: 0, check: 0 }; (e.hours || []).forEach(function (h) { s.pick += h.pick; s.pack += h.pack; s.check += h.check; }); return s; }
      function row(e, label, cls, attr, withWork) {
        var done = dueDone(e), left = dueLeft(e), w = withWork ? sums(e) : null;
        return '<tr class="' + cls + '"' + attr + '><td class="nowrap">' + label + '</td><td class="num">' + fmt(done + left) + '</td><td class="num">' + fmt(done) + '</td>' +
          '<td class="num b' + (left ? ' warntx' : '') + '">' + fmt(left) + '</td><td class="barcell">' + compBar(done, left) + '</td><td class="num b">' + pct(done, done + left) + '</td>' +
          '<td class="num' + (e.overdue ? ' badtx b' : '') + '">' + (withWork ? fmt(e.overdue) : '') + '</td><td class="num">' + fmt(inHand(e)) + '</td><td class="num ok">' + fmt(e.shipped) + '</td>' +
          '<td class="num dim">' + (w ? fmt(w.pick) : '') + '</td><td class="num dim">' + (w ? fmt(w.pack) : '') + '</td><td class="num dim">' + (w ? fmt(w.check) : '') + '</td></tr>';
      }
      list.forEach(function (c) {
        var open = !!S.expanded[c.id];
        rows += row(c, '<span class="tw">' + (open ? '▾' : '▸') + '</span>' + dot(c.color) + '<b>' + esc(c.name) + '</b>', 'click grp', ' data-act="expand" data-id="' + esc(c.id) + '"', true);
        if (!open) return;
        var ln = S.lines[c.id];
        if (!ln) rows += '<tr><td colspan="12" class="dim sub">' + esc(t('linesLoading')) + '…</td></tr>';
        else if (ln.error) rows += '<tr><td colspan="12" class="bad sub">' + esc(ln.error) + '</td></tr>';
        else {
          var shown = ln.filter(function (x) { return inHand(x) + x.shipped + dueLeft(x) + dueDone(x) > 0; }).sort(function (x, y) { return (y.shipped + inHand(y)) - (x.shipped + inHand(x)); });
          if (!shown.length) rows += '<tr><td colspan="12" class="dim sub">' + esc(t('noLines')) + '</td></tr>';
          shown.forEach(function (x) { rows += row(x, '<span class="sub">' + esc(x.name) + '</span>', '', '', false); });
        }
      });
      rows += row(a, '<b>' + esc(t('total')) + '</b>', 'sum', '', true);
      var th = '<tr><th>' + esc(t('carrier')) + ' / ' + esc(t('line')) + '</th><th class="num">' + esc(t('dueTotal')) + '</th><th class="num">' + esc(t('dueDone')) + '</th><th class="num">' + esc(t('dueLeft')) +
        '</th><th></th><th class="num">' + esc(t('completion')) + '</th><th class="num">' + esc(t('overdue')) + '</th><th class="num">' + esc(t('backlog')) + '</th><th class="num">' + esc(t('shippedToday')) +
        '</th><th class="num">' + esc(t('picked')) + '</th><th class="num">' + esc(t('packed')) + '</th><th class="num">' + esc(t('reviewed')) + '</th></tr>';
      return card(t('byCarrier'), t('byCarrierSub'), '<div class="scroll"><table class="tb">' + th + rows + '</table></div><div class="note">' + esc(t('idle')) + '</div>');
    }

    /* ---------- phone layout: blocks instead of wide tables ---------- */
    function stageChips(e) {
      var s = '', er = (e.wip && e.wip.Error) || 0;
      STAGES.forEach(function (k) { var v = (e.wip && e.wip[k]) || 0; if (v) s += '<span>' + dot(STAGE_COLOR[k]) + esc(stageName(k)) + ' <b>' + fmt(v) + '</b></span>'; });
      if (er) s += '<span class="badtx">' + esc(t('error')) + ' <b>' + fmt(er) + '</b></span>';
      return s;
    }
    function stageBar(e) {
      var s = '';
      STAGES.forEach(function (k) { var v = (e.wip && e.wip[k]) || 0; if (v) s += '<i style="flex:' + v + ';background:' + STAGE_COLOR[k] + '"></i>'; });
      return s ? '<div class="sbar">' + s + '</div>' : '';
    }
    function stageCardM(a, list) {
      function row(e, label, cls) { return '<div class="row' + cls + '"><div class="rh"><span class="nm">' + label + '</span><span class="grow"></span><span class="big">' + fmt(inHand(e)) + '</span></div>' + stageBar(e) + '<div class="chips2">' + stageChips(e) + '</div></div>'; }
      return card(t('stages'), '', list.map(function (c) { return row(c, dot(c.color) + esc(c.name), ''); }).join('') + row(a, esc(t('total')), ' tot'));
    }
    function carrierCardM(a, list) {
      function row(e, label, cls, attr, big) {
        var done = dueDone(e), left = dueLeft(e);
        return '<div class="row ' + cls + '"' + attr + '><div class="rh">' + label + '<span class="grow"></span><span class="' + (big ? 'big' : 'b') + '">' + pct(done, done + left) + '</span></div>' + compBar(done, left) +
          '<div class="rh mut"><span>' + fmt(done) + ' / ' + fmt(done + left) + ' ' + esc(t('done')) + '</span><span class="grow"></span><span>' + fmt(left) + ' ' + esc(t('left')) +
          (big && e.overdue ? ' · <b class="badtx">' + fmt(e.overdue) + ' ' + esc(t('overdue').toLowerCase()) + '</b>' : '') + '</span></div></div>';
      }
      var rows = '';
      list.forEach(function (c) {
        var open = !!S.expanded[c.id];
        rows += row(c, '<span class="nm"><span class="tw">' + (open ? '▾' : '▸') + '</span>' + dot(c.color) + esc(c.name) + '</span>', 'click', ' data-act="expand" data-id="' + esc(c.id) + '"', true);
        if (!open) return;
        var ln = S.lines[c.id];
        if (!ln) rows += '<div class="row ln dim">' + esc(t('linesLoading')) + '…</div>';
        else if (ln.error) rows += '<div class="row ln bad">' + esc(ln.error) + '</div>';
        else {
          var shown = ln.filter(function (x) { return inHand(x) + x.shipped + dueLeft(x) + dueDone(x) > 0; }).sort(function (x, y) { return (y.shipped + inHand(y)) - (x.shipped + inHand(x)); });
          if (!shown.length) rows += '<div class="row ln dim">' + esc(t('noLines')) + '</div>';
          shown.forEach(function (x) { rows += row(x, '<span class="nm2">' + esc(x.name) + '</span>', 'ln', '', false); });
        }
      });
      rows += row(a, '<span class="nm">' + esc(t('total')) + '</span>', 'tot', '', true);
      return card(t('byCarrier'), '', rows + '<div class="note">' + esc(t('idle')) + '</div>');
    }
    /* Hours run downwards, newest first; hours with nothing in them are left out. */
    function hourlyCardM(a, list) {
      var e = a, cur = nowIn(S.wh.tz).hour, rows = '', tot = [0, 0, 0, 0, 0];
      list.forEach(function (c) { if (c.id === S.sel) e = c; });
      if (e === a) S.sel = '';
      var hs = e.hours || [], ship = e === a && S.hourShip ? S.hourShip : null;
      function n(v, cls) { return '<td' + (cls ? ' class="' + cls + '"' : '') + '>' + (v ? fmt(v) : '<span class="zero">·</span>') + '</td>'; }
      for (var h = cur; h >= 0; h--) {
        var x = hs[h] || {}, v = [x.pick || 0, x.pack || 0, x.check || 0, ship ? ship.today[h] || 0 : 0, ship ? ship.yesterday[h] || 0 : 0];
        v.forEach(function (y, i) { tot[i] += y; });
        if (h !== cur && !(v[0] || v[1] || v[2] || v[3] || v[4])) continue;
        rows += '<tr' + (h === cur ? ' class="cur"' : '') + '><td>' + pad(h) + (h === cur ? ' <em>' + esc(t('partial')) + '</em>' : '') + '</td>' + n(v[0]) + n(v[1]) + n(v[2]) + (ship ? n(v[3], 'b') + n(v[4], 'dim') : '') + '</tr>';
      }
      rows += '<tr class="sum"><td class="b">' + esc(t('total')) + '</td>' + n(tot[0], 'b') + n(tot[1], 'b') + n(tot[2], 'b') + (ship ? n(tot[3], 'b') + n(tot[4], 'dim') : '') + '</tr>';
      var head = '<tr><th>' + esc(t('hour')) + '</th><th>' + esc(t('picked')) + '</th><th>' + esc(t('packed')) + '</th><th>' + esc(t('reviewed')) + '</th>' + (ship ? '<th>' + esc(t('shipS')) + '</th><th>' + esc(t('yestS')) + '</th>' : '') + '</tr>';
      var chips = '<span class="chips"><span class="chip' + (e === a ? ' on' : '') + '" data-act="sel" data-id="">' + esc(t('all')) + '</span>' +
        list.map(function (c) { return '<span class="chip' + (c === e ? ' on' : '') + '" data-act="sel" data-id="' + esc(c.id) + '">' + dot(c.color) + esc(c.name) + '</span>'; }).join('') + '</span>';
      return card(t('hourly'), '', '<div class="chiprow">' + chips + '</div><table class="tb mh">' + head + rows + '</table>');
    }

    /* Picked / packed / reviewed per hour for the whole warehouse or one carrier.
       Chart and figures share one fixed-layout table, so every hour's bars sit exactly above its numbers. */
    function hourlyCard(a, list) {
      var e = a, now = nowIn(S.wh.tz), cur = now.hour, h, max = 1;
      list.forEach(function (c) { if (c.id === S.sel) e = c; });
      if (e === a) S.sel = '';
      var hs = e.hours || [];
      for (h = 0; h < 24; h++) { var x = hs[h] || {}; max = Math.max(max, x.pick || 0, x.pack || 0, x.check || 0); }
      function hc(j) { return 'hr' + (j === cur ? ' cur' : '') + (j > cur ? ' fut' : ''); }
      var colgroup = '<colgroup><col class="c0">', chart = '<tr class="chart"><td class="axis"><span>' + fmt(max) + '</span><span>' + fmt(Math.round(max / 2)) + '</span><span>0</span></td>',
        head = '<tr class="hrow"><th>' + esc(t('hour')) + '</th>';
      for (h = 0; h < 24; h++) {
        var y = hs[h] || { pick: 0, pack: 0, check: 0 };
        colgroup += '<col>';
        chart += '<td class="' + hc(h) + '" title="' + pad(h) + ':00 · ' + esc(t('picked')) + ' ' + y.pick + ' · ' + esc(t('packed')) + ' ' + y.pack + ' · ' + esc(t('reviewed')) + ' ' + y.check + '">' +
          '<div class="bars"><i class="p1" style="height:' + (y.pick / max * 100) + '%"></i><i class="p2" style="height:' + (y.pack / max * 100) + '%"></i><i class="p3" style="height:' + (y.check / max * 100) + '%"></i></div></td>';
        head += '<th class="' + hc(h) + '">' + pad(h) + (h === cur ? '<em>' + esc(t('partial')) + '</em>' : '') + '</th>';
      }
      colgroup += '<col class="c1"></colgroup>'; chart += '<td></td></tr>'; head += '<th class="num">' + esc(t('total')) + '</th></tr>';
      /* today = true: hours that have not started yet stay empty instead of showing a zero */
      function line(label, get, cls, today) {
        var s = '<tr><td class="nowrap ' + (cls || '') + '">' + label + '</td>', tot = 0;
        for (var j = 0; j < 24; j++) { var v = get(j) || 0; tot += v; s += '<td class="' + hc(j) + ' ' + (cls || '') + '">' + (v ? fmt(v) : (today && j > cur ? '' : '<span class="zero">·</span>')) + '</td>'; }
        return s + '<td class="num b">' + fmt(tot) + '</td></tr>';
      }
      var body = line('<i class="lg p1"></i>' + esc(t('picked')), function (j) { return (hs[j] || {}).pick; }, '', true) +
        line('<i class="lg p2"></i>' + esc(t('packed')), function (j) { return (hs[j] || {}).pack; }, '', true) +
        line('<i class="lg p3"></i>' + esc(t('reviewed')), function (j) { return (hs[j] || {}).check; }, '', true) +
        line(esc(t('received')), function (j) { return (hs[j] || {}).recv; }, 'dim', true);
      if (e === a && S.hourShip) {
        body += line(esc(t('shipToday')), function (j) { return S.hourShip.today[j]; }, 'b', true) +
          line(esc(t('shipYesterday')), function (j) { return S.hourShip.yesterday[j]; }, 'dim') +
          line(esc(t('shipLastWeek')), function (j) { return S.hourShip.lastWeek[j]; }, 'dim');
      }
      var chips = '<span class="chips"><span class="chip' + (e === a ? ' on' : '') + '" data-act="sel" data-id="">' + esc(t('all')) + '</span>' +
        list.map(function (c) { return '<span class="chip' + (c === e ? ' on' : '') + '" data-act="sel" data-id="' + esc(c.id) + '">' + dot(c.color) + esc(c.name) + '</span>'; }).join('') + '</span>';
      return card(t('hourly'), t('hourlySub'), '<div class="chiprow">' + chips + '</div><div class="scroll"><table class="tb hrs">' + colgroup + chart + head + body + '</table></div>');
    }

    /* ---------- events ---------- */
    root.addEventListener('click', function (e) {
      var el = e.target.closest ? e.target.closest('[data-act]') : null;
      if (!el || el.disabled) return;
      var act = el.getAttribute('data-act');
      if (act === 'sel') { S.sel = el.getAttribute('data-id'); renderBody(); }
      else if (act === 'expand') {
        var id = el.getAttribute('data-id');
        S.expanded[id] = !S.expanded[id]; renderBody();
        if (S.expanded[id] && !S.lines[id]) loadLines(id, S.day).then(function () { renderBody(); });
      }
    });
    /* Runs only while the dashboard tab is showing: keeps the status line current and re-reads when the interval is up. */
    setInterval(function () {
      if (!S.open || SUM_BUSY) return;
      renderStatus();
      if (autoOn() && !S.loading && S.updatedAt && Date.now() >= S.nextAt) reload();
    }, 1000);

    /* Showing or hiding the tab. The first showing reads everything; later the timer above decides. */
    function setActive(on) {
      on = !!on;
      if (on === S.open) return;
      S.open = on;
      if (!on) return;
      S.authLost = false; renderBody();
      if (!S.updatedAt && !S.loading) reload();
    }

    /* ---------- styles ---------- */
    function css() {
      return [
        ':host{all:initial;display:block;height:100%}*{box-sizing:border-box}[hidden]{display:none!important}',
        '.panel{height:100%;display:flex;flex-direction:column;background:#f3f5f9;color:#1f2733;font:13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;font-variant-numeric:tabular-nums}',
        '.hd{display:flex;flex-wrap:wrap;align-items:center;gap:10px 14px;padding:10px 20px;background:#fff;border-bottom:1px solid #e3e7ee}',
        '.ttl{font-size:17px;font-weight:700}.wh{display:inline-flex;align-items:baseline;gap:8px}.wh b{font-size:15px;padding:2px 10px;border-radius:6px;background:#eef3ff;color:#1f58e6}.wh span{font-size:12px;color:#667085}',
        '.hd label{display:flex;align-items:center;gap:6px;color:#667085;font-size:12px}',
        'select{height:30px;padding:0 8px;border:1px solid #d0d5dd;border-radius:6px;background:#fff;color:#1f2733;font:inherit;font-size:13px}',
        '.btn{height:30px;padding:0 12px;border:1px solid #d0d5dd;border-radius:6px;background:#fff;color:#344054;font:inherit;font-size:13px;cursor:pointer;white-space:nowrap}.btn:hover{border-color:#2f6bff;color:#2f6bff}',
        '.btn.pri{background:#2f6bff;border-color:#2f6bff;color:#fff}.btn.pri:hover{background:#1f58e6;color:#fff}',
        '.status{flex:1;min-width:160px;text-align:right;color:#667085;font-size:12px}.bad{color:#d92d20}',
        '.x{width:30px;height:30px;border:0;border-radius:6px;background:transparent;font-size:16px;color:#475467;cursor:pointer}.x:hover{background:#f2f4f7}',
        '.body{flex:1;overflow:auto;padding:8px 20px 8px}',
        '.msg{padding:60px 0;text-align:center;color:#667085;font-size:14px}.notice{margin-bottom:12px;padding:8px 14px;border-radius:8px;background:#fffaeb;border:1px solid #fedf89;color:#93370d}',
        '.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;margin-bottom:10px}',
        '.kpi{background:#fff;border:1px solid #e3e7ee;border-radius:10px;padding:8px 14px;min-width:0}.kpi .k{font-size:12px;color:#667085}',
        '.kpi .v{font-size:24px;font-weight:700;line-height:1.2;margin:1px 0}.kpi .s{font-size:12px;color:#667085;line-height:1.35}',
        '.kpi.ok .v{color:#2f6bff}.kpi.bad .v{color:#d92d20}.kpi.warn .v{color:#b54708}.kpi.good .v{color:#067647}',
        '.card{background:#fff;border:1px solid #e3e7ee;border-radius:10px;margin-bottom:10px;min-width:0}',
        '.ch{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 10px;padding:10px 16px 2px}.ch b{font-size:15px}.ch span{font-size:12px;color:#667085}',
        '.pipe{display:flex;gap:2px;height:28px;margin:6px 16px 2px;border-radius:6px;overflow:hidden}.pipe i{display:flex;align-items:center;justify-content:center;min-width:3px;overflow:hidden}',
        '.pipe span{font-style:normal;font-size:12px;font-weight:600;color:#1f2733;white-space:nowrap;padding:0 6px}',
        '.scroll{overflow-x:auto;padding:2px 8px 6px}',
        '.tb{width:100%;border-collapse:collapse}.tb th{font-size:12px;font-weight:600;color:#667085;text-align:left;padding:6px 8px;border-bottom:1px solid #e3e7ee;white-space:nowrap}',
        '.tb td{padding:5px 8px;border-bottom:1px solid #f0f2f5;vertical-align:middle}.tb tr:last-child td{border-bottom:0}',
        '.num{text-align:right!important;white-space:nowrap}.b{font-weight:600}.dim{color:#98a2b3}.nowrap{white-space:nowrap}.zero{color:#d0d5dd}.ok{color:#1f58e6}.badtx{color:#d92d20}.warntx{color:#b54708}',
        '.click{cursor:pointer}.click:hover td{background:#eef3ff}.grp td{background:#f7f8fa}.sum td{border-top:2px solid #e3e7ee;background:#fafbfc}',
        '.cd{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:5px;vertical-align:-1px}.tw{display:inline-block;width:16px;color:#667085}.sub{padding-left:34px!important}td .sub{padding-left:26px!important;display:inline-block}',
        '.barcell{width:16%;min-width:90px}.hb{height:12px;background:#f2f4f7;border-radius:3px;overflow:hidden}.hb i{display:block;height:100%}',
        '.note{padding:0 16px 8px;font-size:12px;color:#667085}',
        '.chiprow{padding:6px 16px 0}.chips{display:flex;flex-wrap:wrap;gap:6px}.chip{padding:3px 10px;border:1px solid #d0d5dd;border-radius:14px;font-size:12px;cursor:pointer;white-space:nowrap}.chip.on{border-color:#2f6bff;background:#eef3ff;color:#1f58e6;font-weight:600}',
        /* two cards side by side from 1400px up; tighter cells so both tables fit half the width */
        '.duo{display:grid;grid-template-columns:minmax(0,1fr);gap:10px;margin-bottom:10px}.duo .card{margin-bottom:0}',
        '@media (min-width:1400px){.duo{grid-template-columns:minmax(0,1fr) minmax(0,1fr)}.duo .tb th{padding:6px 5px}.duo .tb td{padding:5px 5px}.duo .tb th{font-size:11.5px}.duo .barcell{width:11%;min-width:56px}.duo .scroll{padding:2px 6px 6px}.duo .cd{margin-right:3px}}',
        '.p1{background:#9db8ff}.p2{background:#2f6bff}.p3{background:#12b76a}',
        '.lg{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:6px}',
        /* hourly card: one table, label column + 24 equal hour columns + total */
        '.hrs{table-layout:fixed;min-width:1340px}.hrs col.c0{width:180px}.hrs col.c1{width:76px}',
        '.hrs td.hr,.hrs th.hr{text-align:center;padding:6px 1px;white-space:nowrap;overflow:hidden;font-variant-numeric:tabular-nums}',
        '.hrs td.hr+td.hr,.hrs th.hr+th.hr{border-left:1px solid #f0f2f5}',
        '.hrs tr.chart td{padding:6px 0 0;border-bottom:0;vertical-align:bottom}.hrs tr.chart td.hr{background:#f8f9fb;border-left:1px solid #fff}',
        '.hrs .bars{height:100px;display:flex;align-items:flex-end;justify-content:center;gap:2px;padding:0 4px}.hrs .bars i{flex:1;max-width:14px;border-radius:2px 2px 0 0}',
        '.hrs tr.chart td.cur .bars i{opacity:.6}',
        '.hrs td.axis{height:100px;padding:6px 8px 0 0!important;text-align:right;font-size:11px;color:#98a2b3}.hrs td.axis span{display:block;height:50px;line-height:1}.hrs td.axis span:last-child{height:0;position:relative;top:-11px}',
        '.hrs tr.hrow th{border-top:1px solid #d0d5dd;vertical-align:top}.hrs th em{display:block;font-style:normal;font-size:10px;font-weight:500;color:#2f6bff;line-height:1.1}',
        '.hrs th.cur{color:#2f6bff}.hrs td.cur{background:#f5f8ff}.hrs tr.chart td.cur{background:#eaf0ff}.hrs th.fut{color:#b6bdc9}',
        /* phone layout */
        '.ph{font-size:14px}.ph .body{padding:10px 10px 24px;-webkit-overflow-scrolling:touch}.ph .grow{flex:1}',
        '.ph .kpis{grid-template-columns:1fr 1fr;gap:8px}.ph .kpi{padding:9px 12px}.ph .kpi .k{font-size:13px}.ph .kpi .v{font-size:26px}',
        '.ph .card{padding:10px 12px}.ph .ch{padding:0 0 2px}.ph .ch b{font-size:16px}',
        '.ph .row{padding:10px 0;border-top:1px solid #f0f2f5}.ph .ch+.row{border-top:0}.ph .row.tot{border-top:2px solid #e3e7ee}.ph .row.ln{padding:8px 0 8px 22px}',
        '.ph .rh{display:flex;align-items:baseline;gap:8px}.ph .nm{font-size:15px;font-weight:700}.ph .nm2{font-size:14px;font-weight:600}.ph .big{font-size:18px;font-weight:700}.ph .mut{color:#667085;font-size:13px}.ph .bad{color:#d92d20}',
        '.ph .sbar{display:flex;gap:1px;height:10px;border-radius:5px;overflow:hidden;margin:6px 0 5px}.ph .sbar i{display:block;min-width:2px}',
        '.ph .chips2{display:flex;flex-wrap:wrap;gap:4px 12px;font-size:13px;color:#344054}.ph .chips2 b{font-weight:600}.ph .chips2 .cd{width:8px;height:8px;margin-right:4px}',
        '.ph .hb{height:10px;border-radius:5px;margin:6px 0 4px}.ph .note{padding:8px 0 0}',
        '.ph .chiprow{padding:4px 0 8px}.ph .chips{flex-wrap:nowrap;overflow-x:auto}.ph .chip{padding:5px 11px;font-size:13px}',
        '.ph .mh th{text-align:right;padding:6px 4px}.ph .mh td{font-size:14px;text-align:right;padding:7px 4px;white-space:nowrap}.ph .mh th:first-child,.ph .mh td:first-child{text-align:left}',
        '.ph .mh tr.cur td{background:#f5f8ff;font-weight:700}.ph .mh em{font-style:normal;font-size:11px;font-weight:500;color:#2f6bff}.ph .msg{padding:40px 0}'

      ].join('');
    }

    return {
      el: host, setActive: setActive, statusHtml: statusHtml,
      refresh: function () { S.authLost = false; reload(); },
      setLang: function (l) { if (l !== S.lang) { S.lang = l; renderBody(); } },
      autoSec: function () { return S.refreshSec; },
      setAuto: function (n) { S.refreshSec = n; savePrefs(); S.nextAt = Date.now() + n * 1000; renderStatus(); },
      wh: function () { return S.wh; }
    };
  }


  /* ---------- styles ---------- */
  function css() {
    return [
      ':host{all:initial}*{box-sizing:border-box}[hidden]{display:none!important}',
      '.fab{position:fixed;left:20px;bottom:20px;z-index:2147483000;height:40px;padding:0 18px;border:0;border-radius:20px;background:#0e9384;color:#fff;font:600 14px/40px -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;box-shadow:0 6px 18px rgba(14,147,132,.35);cursor:pointer}',
      '.fab:hover{background:#0b7a6e}.fab{touch-action:none;user-select:none;-webkit-user-select:none}.fab.drag{cursor:grabbing;box-shadow:0 10px 26px rgba(14,147,132,.5)}',
      '.panel{position:fixed;inset:0;z-index:2147483002;display:flex;flex-direction:column;background:#f3f5f9;color:#1f2733;font:13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;font-variant-numeric:tabular-nums}',
      '.hd{display:flex;flex-wrap:wrap;align-items:center;gap:10px 14px;padding:10px 20px;background:#fff;border-bottom:1px solid #e3e7ee}',
      '.ttl{font-size:17px;font-weight:700}.wh{font-size:15px;font-weight:700;padding:2px 10px;border-radius:6px;background:#eef3ff;color:#1f58e6}.muted{color:#667085;font-size:12px}.grow{flex:1}',
      '.vo{display:inline-block;font-size:12px;font-weight:700;padding:2px 9px;border-radius:6px;background:#f2f4f7;color:#475467;border:1px solid #d0d5dd;white-space:nowrap}.vonly input[data-bind="row"],.vonly input[data-bind="all"],.vonly input[data-bind="down"],.vonly .ch label.ck,.vonly .gh label.ck{display:none}',
      '.btn{height:30px;padding:0 12px;border:1px solid #d0d5dd;border-radius:6px;background:#fff;color:#344054;font:inherit;font-size:13px;cursor:pointer;white-space:nowrap}.btn:hover{border-color:#2f6bff;color:#2f6bff}',
      '.btn.pri{background:#2f6bff;border-color:#2f6bff;color:#fff;font-weight:600}.btn.pri:hover{background:#1f58e6;color:#fff}.btn.big{height:36px;padding:0 18px;font-size:14px}',
      '.btn:disabled,.btn.pri:disabled{background:#f2f4f7;border-color:#e3e7ee;color:#98a2b3;cursor:not-allowed}',
      '.tabs{display:flex;gap:4px;padding:0 20px;background:#fff;border-bottom:1px solid #e3e7ee}.tab{padding:8px 16px;border-bottom:2px solid transparent;cursor:pointer;color:#667085;font-size:14px}.tab.on{border-color:#2f6bff;color:#1f58e6;font-weight:600}',
      '.body{flex:1;overflow:auto;padding:16px 20px 40px}.bwrap{flex:1;min-height:0}.hd label{display:flex;align-items:center;gap:6px}.hd select{height:30px;padding:0 8px;border:1px solid #d0d5dd;border-radius:6px;background:#fff;color:#1f2733;font:inherit;font-size:13px}',
      '.msg{margin-bottom:12px;padding:8px 14px;border-radius:8px;border:1px solid}.msg.bad{background:#fef3f2;border-color:#fecdca;color:#b42318}.msg.warnbox{background:#fffaeb;border-color:#fedf89;color:#93370d}.msg.info{background:#eef3ff;border-color:#c7d7fe;color:#1f58e6}',
      '.empty{padding:50px 0;text-align:center;color:#667085;font-size:14px}.empty.small{padding:18px 0}.bad{color:#d92d20}',
      '.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px;margin-bottom:14px}',
      '.kpi{background:#fff;border:1px solid #e3e7ee;border-radius:10px;padding:12px 14px;min-width:0}.kpi .k{font-size:12px;color:#667085}.kpi .v{font-size:26px;font-weight:700;line-height:1.25;margin:2px 0}.kpi .s{font-size:12px;color:#667085}',
      '.kpi.act .v{color:#2f6bff}.kpi.bad .v{color:#d92d20}',
      '.card{background:#fff;border:1px solid #e3e7ee;border-radius:10px;margin-bottom:14px;min-width:0}',
      '.ch{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;padding:12px 16px}.ch b{font-size:15px}.ch .cnt{font-size:13px;color:#667085}.grp{cursor:pointer;user-select:none}.tw{display:inline-block;width:16px;color:#667085}',
      '.rule{padding:10px 16px;display:flex;flex-wrap:wrap;gap:8px 18px;align-items:center;font-size:12px;color:#475467}.rule i{font-style:normal}',
      '.sw{display:inline-flex;border:1px solid #d0d5dd;border-radius:8px;overflow:hidden}.sw button{border:0;background:#fff;padding:5px 12px;font:inherit;font-size:12px;color:#475467;cursor:pointer;white-space:nowrap}.sw button+button{border-left:1px solid #d0d5dd}.sw button.on{background:#2f6bff;color:#fff;font-weight:600}',
      '.rule.fc{padding-top:0}.rule.fc.top{padding-top:10px}.ph .swrow.top{padding-top:10px}.sw button.on.warn{background:#b54708}.hold{margin:0 16px 10px;padding:8px 12px;border-radius:8px;background:#fffaeb;border:1px solid #fedf89;color:#93370d;font-size:12px;font-weight:600}.why.hold{background:#fffaeb;color:#93370d}.why.go{background:#ecfdf3;color:#067647}tr.held td{color:#98a2b3}tr.held td .why{color:#93370d}',
      '.ph .swl{font-size:12px;color:#667085;padding:0 0 4px}.ph .hold{margin:0 12px 10px;font-size:13px}.ph .row.held .chips,.ph .row.held .big{opacity:.5}',
      '.rnote{padding:0 16px 10px;font-size:12px;color:#667085}.rnote.bad{color:#b42318;font-weight:600}.why.due{background:#fffaeb;color:#b54708}.why.age{background:#eef4ff;color:#3538cd}.agetop{display:flex;align-items:center;gap:10px;padding:0 16px 10px;font-size:13px}.ph .agetop select{flex:1;min-width:0;height:36px;font-size:16px}.card.ageun b{color:#b54708}.duec{color:#b54708}',
      '.ph .swrow{padding:0 12px 10px}.ph .sw{display:flex}.ph .sw button{flex:1;padding:9px 10px;font-size:14px}.ph .rnote{padding:0 12px 10px;font-size:12px}',
      '.trial{margin:0 16px 10px;padding:8px 12px;border-radius:8px;background:#fffaeb;border:1px solid #fedf89;color:#93370d;font-size:12px}',
      '.bar{display:flex;flex-wrap:wrap;align-items:center;gap:12px;padding:12px 16px;border-top:1px solid #f0f2f5}',
      'label.ck{display:inline-flex;align-items:center;gap:6px;cursor:pointer}',
      '.scroll{overflow-x:auto;padding:0 8px 10px}table{width:100%;border-collapse:collapse}',
      'th{font-size:12px;font-weight:600;color:#667085;text-align:left;padding:7px 8px;border-bottom:1px solid #e3e7ee;white-space:nowrap}',
      'td{padding:7px 8px;border-bottom:1px solid #f0f2f5;vertical-align:middle;white-space:nowrap}tr:last-child td{border-bottom:0}td.wrap{white-space:normal}tr.off td{opacity:.45}',
      '.num{text-align:right}.b{font-weight:600}.dim{color:#98a2b3}',
      '.p{display:inline-block;padding:1px 9px;border-radius:11px;font-size:12px;font-weight:600}.p.vu{background:#fef3f2;color:#b42318}.p.u{background:#fffaeb;color:#b54708}.p.n{background:#f2f4f7;color:#475467}.p.l{background:#f8f9fb;color:#98a2b3;border:1px dashed #d0d5dd}',
      '.arrow{color:#98a2b3;margin:0 6px}',
      '.cnc{display:inline-block;margin-left:6px;padding:0 6px;border-radius:4px;font-size:11px;font-weight:700;line-height:17px}.cnc.c{background:#fef0c7;color:#b54708}.cnc.nc{background:#e0eaff;color:#1f58e6}.why{display:inline-block;padding:1px 8px;border-radius:4px;font-size:12px;margin-right:4px}.why.hot{background:#f4ebff;color:#6d28d9}.why.over{background:#fef3f2;color:#b42318}.why.dense{background:#eef3ff;color:#1f58e6}.why.thin{background:#f2f4f7;color:#667085}',
      '.cd{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:5px;vertical-align:-1px}',
      '.wave{display:grid;grid-template-columns:36px minmax(200px,260px) 180px 1fr auto;align-items:center;gap:12px;padding:11px 16px;border-top:1px solid #f0f2f5}',
      '.wave .no{width:26px;height:26px;border-radius:13px;background:#eef3ff;color:#1f58e6;font-weight:700;display:flex;align-items:center;justify-content:center}.wave .big{font-size:15px;font-weight:700}',
      '.note{padding:10px 16px 12px;font-size:12px;color:#667085}',
      '.ov{position:fixed;inset:0;z-index:2147483003;background:rgba(16,24,40,.45);display:flex;align-items:center;justify-content:center;font:13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;color:#1f2733}',
      '.dlg{width:540px;max-width:92vw;max-height:88vh;overflow:auto;background:#fff;border-radius:12px;padding:22px 24px}.dlg h3{margin:0 0 12px;font-size:17px}',
      '.dlg dl{display:grid;grid-template-columns:150px 1fr;gap:8px 12px;margin:0 0 16px}.dlg dt{color:#667085}.dlg dd{margin:0;font-weight:600}',
      '.dlg .ft{display:flex;justify-content:flex-end;gap:10px;margin-top:4px}.dlg .warn{background:#fffaeb;border:1px solid #fedf89;color:#93370d;border-radius:8px;padding:8px 12px;font-size:12px;margin-bottom:12px}.dlg .warn .ck{display:flex;margin-top:8px;font-weight:600}',
      '.kpis.k3{grid-template-columns:repeat(3,minmax(0,1fr))}.ph .kpis.k3{grid-template-columns:1fr 1fr}.seg{display:flex;height:10px;border-radius:3px;overflow:hidden;min-width:110px;background:#f2f4f7}.seg i{display:block;height:100%}.gl{border-left:1px solid #f0f2f5}th.ctr{text-align:center}',
      '.sc b{font-size:14px}.sc.hi,.sc.hi b{color:#067647}.sc.lo,.sc.lo b{color:#b42318}.sc.few,.sc.few b{color:#98a2b3;font-weight:500}td.mins{color:#667085;white-space:nowrap}.gp{white-space:nowrap}.gp.w{color:#b54708;font-weight:600}.gp.x{color:#b42318;font-weight:700}.ph .scl{margin-top:2px}.ph .scl b.sc{font-size:15px}.sort{cursor:pointer;user-select:none;-webkit-user-select:none}.sort:hover{color:#1d4ed8}.sort.on{color:#1d4ed8}.sort .ar{font-size:9px;margin-left:3px}.sel{cursor:text;user-select:text;-webkit-user-select:text}.cp{margin-left:6px;padding:0 6px;height:20px;border:1px solid #d0d5dd;border-radius:4px;background:#fff;color:#475467;font-size:11px;line-height:18px;font-weight:500;cursor:pointer;visibility:hidden}tr:hover .cp,.cp.ok{visibility:visible}.cp:hover{color:#1d4ed8;border-color:#1d4ed8}.cp.ok{color:#067647;border-color:#067647}tr.click{cursor:pointer}tr.click:hover td{background:#f5f8ff}tr.hasnow td{border-bottom:0;padding-bottom:2px}tr.nowr{cursor:pointer}tr.nowr td{padding:0 8px 8px 30px}.nl{display:flex;flex-wrap:wrap;align-items:center;gap:3px 14px;padding:3px 10px;margin-top:2px;background:#f5f8ff;border-left:3px solid #1f58e6;border-radius:0 4px 4px 0;font-size:12px;white-space:nowrap}.nl .nk{color:#1f58e6;font-weight:700;font-size:11px}.nl .code{font-weight:700;min-width:150px}.nl .ln{min-width:170px}.nl .tm{font-variant-numeric:tabular-nums}.nl .sofar{color:#1f58e6;font-weight:600;min-width:96px}.nl .mu{color:#667085}tr.awayh td{padding:9px 8px 6px;background:#f7f8fa;border-top:2px solid #e3e7ee;font-size:12px;font-weight:700;color:#475467}.awayh .hold2{color:#b54708}tr.away td{color:#667085}tr.away td.b .sel{color:#475467}.ph .awayh{margin:16px 2px 8px;padding-top:10px;border-top:2px solid #e3e7ee;font-size:13px;font-weight:700;color:#475467}.ph .card.away .nm{color:#667085}tr.sum td{background:#fafbfc;border-top:2px solid #e3e7ee}tr.sum+tr.sum td{border-top:1px solid #e3e7ee}tr.sum.tot td{background:#eef2f7;font-weight:700;border-top:2px solid #c9d1dc}tr.grpc td{background:#f7f8fa}td.sub{padding:4px 8px 12px 30px;background:#fbfcfe}td.sub table th{font-size:11px}td.sub td.tm{white-space:nowrap;font-variant-numeric:tabular-nums}td.sub td.sofar{color:#1f58e6}td.sub tr.sec td{padding-top:10px;font-size:11px;font-weight:700;color:#667085;border-bottom:1px solid #e3e7ee}td.sub tr.fin td{color:#667085}td.sub tr.fin td.b{font-weight:500}.ind{padding-left:22px;font-weight:400}.mid{font-size:19px}',
      '.fldck{display:flex!important;align-items:flex-start;gap:8px;margin-bottom:12px;font-size:12px;color:#475467}',
      '.fld{display:block;margin-bottom:12px}.fld span{display:block;font-size:12px;color:#667085;margin-bottom:4px}.fld input{width:100%;height:32px;padding:0 10px;border:1px solid #d0d5dd;border-radius:6px;font:inherit;color:#1f2733}',
      /* phone layout. The button is drawn while the page is still 1200 wide (shrunk to a third), so it is made three times larger. */
      '.fab.ph{left:36px;bottom:36px;height:112px;padding:0 48px;border-radius:56px;font-size:38px;line-height:112px}',
      '.panel.ph{font-size:14px;padding-bottom:env(safe-area-inset-bottom)}.ph .hd{display:block;padding:10px 12px 8px}.ph .r1,.ph .r2{display:flex;align-items:center;gap:8px}.ph .r2{margin-top:6px}.ph .r2 .muted{flex:1;min-width:0}',
      '.ph .btn{height:36px;padding:0 14px;border-radius:8px;font-size:14px}.ph .btn.sm{height:32px;padding:0 10px;font-size:13px}.ph .btn.x{width:36px;padding:0;border:0;font-size:18px;color:#475467}',
      '.ph .hd select{height:32px;font-size:16px}.ph .wh{font-size:14px;padding:2px 9px}',
      '.ph .tabs{padding:0 6px;gap:2px;overflow-x:auto;white-space:nowrap;-webkit-overflow-scrolling:touch;scrollbar-width:none}.ph .tabs::-webkit-scrollbar{display:none}.ph .tab{flex:none;padding:11px 12px}',
      '.ph .body{padding:10px 10px 24px;-webkit-overflow-scrolling:touch}.ph .kpis{grid-template-columns:1fr 1fr;gap:8px;margin-bottom:10px}.ph .kpi{padding:9px 12px}.ph .kpi .k{font-size:13px}.ph .kpi .v{font-size:22px}.ph .mid{font-size:15px}',
      '.ph .card{margin-bottom:10px}.ph .ch{padding:10px 12px 6px}.ph .ch b{font-size:16px}.ph .msg{font-size:13px}.ph .note{padding:8px 12px 10px}.ph .body>.note{padding:4px 2px 0}',
      '.ph .rule{padding:9px 12px;flex-wrap:nowrap;gap:8px;font-size:13px;cursor:pointer}.ph .rlist{padding:0 12px 10px;font-size:13px;color:#475467}.ph .rlist div{padding:4px 0}',
      '.ph .gh{display:flex;align-items:center;gap:8px;padding:10px 12px}.ph input[type=checkbox]{width:22px;height:22px;flex:none;margin:0;accent-color:#2f6bff}',
      '.ph .it{display:flex;gap:10px;padding:10px 12px;border-top:1px solid #f0f2f5}.ph .it.off{opacity:.45}.ph .m{flex:1;min-width:0}',
      '.ph .l1,.ph .rh{display:flex;align-items:baseline;gap:8px}.ph .code,.ph .nm{font-size:15px;font-weight:700}.ph .cnt{font-size:13px;color:#667085}.ph .l2{font-size:13px;color:#475467;margin:1px 0 5px;overflow-wrap:anywhere}',
      '.ph .chg{display:flex;align-items:center;gap:4px 6px;flex-wrap:wrap}.ph .arrow{margin:0}.ph .why{margin-right:0}',
      '.ph .more{padding:10px 12px;border-top:1px solid #f0f2f5;font-size:13px;color:#1f58e6;text-align:center;cursor:pointer}',
      '.foot{background:#fff;border-top:1px solid #e3e7ee;padding:10px 12px 12px}.foot .r{display:flex;gap:8px}.ph .foot .btn{height:46px;font-size:15px}.ph .foot .btn.pri{flex:1;min-width:0;white-space:normal;line-height:1.2}.foot .last{margin-top:6px;font-size:12px;color:#667085}',
      '.ph .row{padding:10px 12px;border-top:1px solid #f0f2f5}.ph .big{font-size:18px;font-weight:700}.ph .mut{color:#667085;font-size:13px}',
      '.ph .chips{display:flex;flex-wrap:wrap;gap:4px 12px;font-size:13px;color:#344054;margin-top:4px}.ph .chips b{font-weight:600}',
      '.ph .no{width:24px;height:24px;border-radius:12px;background:#eef3ff;color:#1f58e6;font-weight:700;font-size:13px;display:inline-flex;align-items:center;justify-content:center;flex:none;align-self:center}',
      '.ph .sortbar{display:flex;align-items:center;gap:8px;margin-bottom:8px;font-size:13px;color:#667085}.ph .sortbar select{flex:1;min-width:0;height:36px;padding:0 8px;border:1px solid #d0d5dd;border-radius:8px;background:#fff;color:#1f2733;font-size:16px}',
      '.ph .pc{padding:10px 12px}.ph .pc>.rh{align-items:center}.ph .trio{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;margin:8px 0 6px}.ph .trio.four{grid-template-columns:repeat(4,1fr)}.ph .trio.four>div{padding:6px}.ph .trio.four .k{font-size:11px}',
      '.ph .trio>div{background:#f7f8fa;border-radius:8px;padding:6px 8px;min-width:0}.ph .trio .k{font-size:12px;color:#667085;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.ph .trio .v{font-size:17px;font-weight:700;line-height:1.2}.ph .trio .s{font-size:12px;color:#667085}',
      '.ph .seg{height:10px;border-radius:5px;margin:2px 0 5px;min-width:0}.ph .cp{visibility:visible;height:28px;padding:0 10px;font-size:12px;line-height:26px;margin-left:0}',
      '.ph .card.tot{background:#eef2f7;border-color:#c9d1dc}.ph .card.tot .trio>div{background:#fff}.ph .ot{padding:8px 0 2px;border-top:1px solid #f0f2f5;margin-top:8px}.ot.fin .code{color:#667085;font-weight:500}.pc .sec{margin-top:12px;padding-top:8px;border-top:1px solid #e3e7ee;font-size:12px;font-weight:700;color:#667085}.ot .tm{color:#344054}.ph .names{margin-top:4px;display:flex;flex-wrap:wrap;gap:4px}',
      '.ov.ph{align-items:flex-end}.ph .dlg{width:100%;max-width:100%;max-height:86vh;border-radius:18px 18px 0 0;padding:18px 16px calc(18px + env(safe-area-inset-bottom));font-size:15px}',
      '.ph .dlg dl{grid-template-columns:auto 1fr;gap:10px 12px}.ph .dlg dd{text-align:right}.ph .dlg .ft{gap:8px}.ph .dlg .ft .btn{flex:1;height:48px;font-size:16px;padding:0 8px}.ph .dlg .ft .grow{display:none}.ph .dlg .warn{font-size:13px}.ph .fld input{height:40px;font-size:16px}'

    ].join('');
  }
})();
