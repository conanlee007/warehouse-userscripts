// ==UserScript==
// @name         4Dock WCS Live Report
// @namespace    lecangs.wcs.live-report
// @version      1.3.2
// @description  Hourly sort volume, per-lane and per-line reports built from the WCS Scan Log (read-only).
// @homepageURL  https://github.com/conanlee007/warehouse-userscripts
// @updateURL    https://raw.githubusercontent.com/conanlee007/warehouse-userscripts/main/wcs-live-report.user.js
// @downloadURL  https://raw.githubusercontent.com/conanlee007/warehouse-userscripts/main/wcs-live-report.user.js
// @match        https://app.4docktech.com/*
// @run-at       document-idle
// @inject-into  content
// @grant        none
// @noframes
// ==/UserScript==

/* Read-only: this script only calls the same query endpoints the WCS pages call
 *   POST /api/biz/device/getListsByPage          device list
 *   GET  /api/biz/sort-grid-config/gridConfig/N  lane plan (lane -> dock / carrier / direct)
 *   POST /api/biz/sort-dws-scan/page             scan log, paged
 *   POST /api/biz/sort-task/page                 sort tasks: the carrier and direct of each scanned package
 * It never writes anything back to WCS. Scan rows it has already read are kept in this browser's
 * IndexedDB (database "wcsLiveReport") so that only new rows are requested; display preferences
 * go to localStorage. */
(function () {
  'use strict';

  var HOST_ID = 'wcs-live-report-host';
  if (window.top !== window.self || document.getElementById(HOST_ID)) return;

  var PAGE_SIZE = 2000;      // scan-log rows per request (the API accepts at least 5000)
  var MAX_PAGES = 100;       // safety stop: 200,000 rows
  var LOG_PAGE = 100;        // rows per page in the Scan Log tab
  var INCR_BACK_MIN = 15;    // auto-refresh re-reads this many minutes before the newest scan
  var CHECK_EVERY = 10;      // every Nth load compares the local row count with the server's
  var KEEP_DAYS = 14;        // local database keeps this many days of scan rows
  var SAVE_EVERY_MS = 60000; // today's rows are written to the local database at most this often
  var TASK_PAGE = 5000;      // sort tasks per request
  var TASK_LOOKUP_MAX = 15;  // more unknown task ids than this: read the day in bulk instead of one by one
  var REJ_BATCH = 20;         // rejected scans looked up per batch (the scan log is redrawn after each batch)
  var REJ_WINDOW_MIN = 10;    // minutes before and after a reject that count as "what the sorter was running then"
  var TASK_DAYS_BACK = 7;     // how many earlier days of tasks to read when today's do not cover the scans
  var PREF_KEY = 'wcsLiveReport.prefs';
  var FAB_KEY = 'wcsLiveReport.fabPos';

  /* ---------- text ---------- */
  var TEXT = {
    en: {
      fab: 'Live Report', fabTip: 'Click to open; drag to move it', title: 'Live Sort Report', device: 'Device', date: 'Date', today: 'Today', auto: 'Auto-refresh', off: 'Off',
      refresh: 'Refresh', close: 'Close', tabReport: 'Report', tabLog: 'Scan Log', updated: 'Updated', records: 'records', nextIn: 'next refresh in',
      loading: 'Loading', inducted: 'Inducted', sorted: 'Sorted', rejects: 'Rejects', dataRej: 'Data', unconf: 'Equipment', rate: 'Success rate',
      thisHour: 'This hour', lastHour: 'Last hour', peak: 'Peak hour', avg: 'Avg per active hour', pace: 'pace', soFar: 'so far',
      ofInducted: 'of inducted', hourly: 'Sorted per hour', hourlySub: 'by scan time, device local time, colored by carrier · click a bar to see its scans',
      byLane: 'Sorted by lane', byLaneSub: 'today, by actual lane · click a row to see its scans', lines: 'Sorted per hour', linesSub: 'by carrier and line · scan time, device local time · click a bar or a row to see its scans', carrier: 'Carrier', allLines: 'All lines', carriers: 'Carriers today', taskNote: 'Carrier and line come from each package\'s sort task, so switching lane plans during the day does not move packages between lines.', taskFail: 'Sort tasks could not be read, so lines fall back to the lane plan that is active now.',
      lane: 'Lane', dock: 'Dock', line: 'Line', share: 'Share', lastScan: 'Last scan', total: 'Total', rejectLane: 'Reject lane', notInPlan: 'not in plan',
      closed: 'Closed', plan: 'Plan', planNote: 'Lines follow the lane plan that is active now. If the plan was switched during the day, earlier packages show under the line the lane has now.',
      noData: 'No scans on this date.', minAgo: 'min ago', hAgo: 'h ago', now: 'now', search: 'Tracking #, scanned code or task #', allLanes: 'All lanes',
      allResults: 'All results', allHours: 'All hours', resOk: 'Sorted', resFail: 'Data reject', resUnconf: 'Equipment reject', lgData: 'Data rejects', lgEquip: 'Equipment rejects (no sort result reported)', exportCsv: 'Export CSV', clear: 'Clear filters',
      scanned: 'Scanned', result: 'Result', tracking: 'Tracking #', code: 'Scanned code', assigned: 'Assigned', actual: 'Actual', error: 'Error',
      sortedAt: 'Sorted at', wmsAt: 'Reported to WMS', task: 'Task #', prev: 'Previous', next: 'Next', of: 'of', rows: 'rows', signIn: 'Not signed in. Sign in to WCS, then press Refresh.',
      cached: 'from local cache', cacheInfo: 'Local cache', deviceDays: 'device-days', keptFor: 'kept for', days: 'days', clearCache: 'Clear cache', cacheOff: 'Local cache is not available in this browser window, so every load reads from WCS.', tabFleet: 'All Sorters', fleetTitle: 'All sorters today', fleetSub: 'each site counts its own local day · click a row to open that sorter', site: 'Warehouse', localTime: 'Local time', status: 'Status', running: 'Running', idle: 'Idle', offline: 'Offline', runningNow: 'Running now', hourlyLocal: 'By hour (local 00–23)', loadFailed: 'load failed', kicked: 'This account was signed in somewhere else, so this session ended. Sign in again, then press Refresh.', rejectReasons: 'Reject reasons', noSorter: 'No device found for this account.', unknown: 'Unknown', partial: 'in progress', dgPending: 'checking…', dgNoTrk: 'No barcode that matches a sort task was read, only:', dgMulti: '{0} tracking numbers read together (packages too close)', dgNoTask: 'no sort task in WCS (last 45 days)', dgOpen: 'is open now', dgClosed: 'is closed now', dgOtherPlan: 'not in the active plan "{0}"; it is lane {2} in plan "{1}"', dgNoLane: 'this line has no lane in any lane plan', dgLineRunning: 'this line was running then (lane {0})', dgRunning: 'the sorter was running {0} then', dgMis: 'assigned to lane {0} but landed in the reject lane', dgGap: 'only {0} s from the next package', dgLater: 'sorted later at {0} to lane {1}', dgEarlier: 'already sorted at {0} to lane {1}, so this is a second pass', dgNotYet: 'not sorted that day', dgTimes: 'rejected {0} times that day', diagnosis: 'Diagnosis'
    },
    zh: {
      fab: '实时报表', fabTip: '点击打开；按住拖动可以挪位置', title: '分拣实时报表', device: '设备', date: '日期', today: '今天', auto: '自动刷新', off: '关闭',
      refresh: '刷新', close: '关闭', tabReport: '报表', tabLog: '扫描记录', updated: '更新于', records: '条记录', nextIn: '下次刷新',
      loading: '加载中', inducted: '上线量', sorted: '分拣成功', rejects: '异常排出', dataRej: '业务异常', unconf: '设备异常', rate: '成功率',
      thisHour: '本小时', lastHour: '上一小时', peak: '峰值小时', avg: '每小时平均（有作业的小时）', pace: '按此速度', soFar: '截至目前',
      ofInducted: '占上线量', hourly: '每小时分拣量', hourlySub: '按扫描时间、设备当地时间统计，颜色区分承运商 · 点击柱子查看该小时的扫描记录',
      byLane: '各格口分拣量', byLaneSub: '当天，按实际落格口统计 · 点击某一行查看该格口的扫描记录', lines: '每小时分拣量', linesSub: '按承运商和线路 · 按扫描时间、设备当地时间统计 · 点击柱子或某一行查看对应的扫描记录', carrier: '承运商', allLines: '全部线路', carriers: '今日承运商', taskNote: '承运商和线路取自每个包裹的分拣任务，当天中途切换格口方案不会影响归属。', taskFail: '分拣任务读取失败，线路暂时按当前启用的格口方案对应。',
      lane: '格口', dock: '月台', line: '线路', share: '占比', lastScan: '最近一件', total: '合计', rejectLane: '异常口', notInPlan: '不在当前方案内',
      closed: '已关闭', plan: '方案', planNote: '线路按当前启用的格口方案对应。如果当天中途切换过方案，切换前的包裹会显示在该格口现在对应的线路下。',
      noData: '这一天没有扫描记录。', minAgo: '分钟前', hAgo: '小时前', now: '刚刚', search: '运单号、扫描码或任务号', allLanes: '全部格口',
      allResults: '全部结果', allHours: '全部小时', resOk: '分拣成功', resFail: '业务异常', resUnconf: '设备异常', lgData: '业务异常', lgEquip: '设备异常（没有回报分拣结果）', exportCsv: '导出 CSV', clear: '清除筛选',
      scanned: '扫描时间', result: '结果', tracking: '运单号', code: '扫描码', assigned: '分配格口', actual: '实际格口', error: '异常原因',
      sortedAt: '落格时间', wmsAt: '回传 WMS', task: '任务号', prev: '上一页', next: '下一页', of: '/', rows: '条', signIn: '未登录。请先登录 WCS，再点刷新。',
      cached: '来自本地缓存', cacheInfo: '本地缓存', deviceDays: '个设备日', keptFor: '保留', days: '天', clearCache: '清除缓存', cacheOff: '这个浏览器窗口里本地缓存不可用，每次都会从 WCS 读取。', tabFleet: '全部分拣机', fleetTitle: '全部分拣机今日情况', fleetSub: '各仓按当地时间的“今天”统计 · 点击某一行打开该分拣机的报表', site: '仓库', localTime: '当地时间', status: '状态', running: '运行中', idle: '空闲', offline: '离线', runningNow: '正在运行', hourlyLocal: '各小时（当地 0–23 点）', loadFailed: '加载失败', kicked: '这个账号在别处登录了，当前会话已失效。请重新登录，再点刷新。', rejectReasons: '异常原因', noSorter: '当前账号下没有找到设备。', unknown: '未知', partial: '进行中', dgPending: '核对中…', dgNoTrk: '没有读到能对应分拣任务的运单条码，读到的是：', dgMulti: '同时读到 {0} 个运单（进包太近）', dgNoTask: 'WCS 里查不到分拣任务（近 45 天）', dgOpen: '现在开着', dgClosed: '现在是关闭的', dgOtherPlan: '当前方案「{0}」没有这条线路，它在方案「{1}」的格口 {2}', dgNoLane: '所有格口方案里都没有这条线路', dgLineRunning: '当时这条线路在分（格口 {0}）', dgRunning: '当时分拣机在分 {0}', dgMis: '分配到格口 {0}，实际进了异常口', dgGap: '和相邻一件只隔 {0} 秒', dgLater: '之后 {0} 已分到格口 {1}', dgEarlier: '之前 {0} 已分到格口 {1}，这次是重复过机', dgNotYet: '当天没有分拣成功', dgTimes: '当天第 {0} 次被排出', diagnosis: '原因说明'
    }
  };
  /* Reject codes as the back end returns them; wording follows the WCS dictionary. */
  var ERR = {
    en: { '1001': 'Device not found', '1002': 'No active barcode rule', '1003': 'Tracking # not found', '1004': 'Verification failed', '1005': 'Package of another warehouse', '1006': 'No lane available',
      '1007': 'No matching sort task', '1008': 'Warehouse not found or disabled', '1009': 'Several sort tasks matched', '1010': 'Carrier not found or disabled', '1011': 'Direct not found or disabled',
      '1012': 'Multiple labels scanned', '1013': 'Duplicate DWS record', '1014': 'DWS record not saved', '1015': 'Other', '1016': 'Landed in another lane than assigned (rejected)',
      '1017': 'Button status not read', '1018': 'DWS did not report the actual lane', '1019': 'Buzzer or lane light not updated', '1020': 'Landed in another lane than assigned (sorted)' },
    zh: { '1001': '设备不存在', '1002': '无启用规则模版', '1003': '匹配不到运单号', '1004': '复核失败', '1005': '非当前仓库包裹', '1006': '无可用格口',
      '1007': '匹配不到分拣任务', '1008': '仓库不存在或未启用', '1009': '匹配到多个分拣任务', '1010': '承运商不存在或未启用', '1011': 'Direct 不存在或未启用',
      '1012': '扫到多个面单', '1013': 'DWS 信息重复', '1014': 'DWS 信息保存失败', '1015': '其它', '1016': '实际格口与分配不一致，异常排出',
      '1017': '获取按钮状态失败', '1018': 'DWS 未回告实际格口', '1019': '蜂鸣器、格口指示灯状态变更失败', '1020': '实际格口与分配不一致，正常排出' }
  };

  /* ---------- state ---------- */
  var prefs = readPrefs();
  var S = {
    open: false, lang: prefs.lang || (/^zh/i.test(navigator.language || '') ? 'zh' : 'en'), tab: 'report',
    devices: [], deviceId: prefs.deviceId || null, date: null, refreshSec: prefs.refreshSec == null ? 30 : prefs.refreshSec,
    rows: [], laneCfg: [], tasks: {}, diag: {}, model: null, loading: false, progress: '', error: '', updatedAt: null, nextAt: 0, seq: 0, authLost: false,
    cache: {}, fleet: { list: [], loading: false, updatedAt: null, error: '', seq: 0 },
    log: { q: '', lane: '', line: '', result: '', hour: '', page: 1 }
  };

  function t(k) { return (TEXT[S.lang] && TEXT[S.lang][k]) || TEXT.en[k] || k; }
  function readPrefs() { try { return JSON.parse(localStorage.getItem(PREF_KEY) || '{}') || {}; } catch (e) { return {}; } }
  function savePrefs() { try { localStorage.setItem(PREF_KEY, JSON.stringify({ lang: S.lang, deviceId: S.deviceId, refreshSec: S.refreshSec })); } catch (e) { /* private mode */ } }
  function esc(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function fmt(n) { return Number(n || 0).toLocaleString('en-US'); }
  function pct(a, b) { return b ? (a / b * 100).toFixed(1) + '%' : '—'; }
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function hhmm(s) { return s ? String(s).slice(11, 16) : '—'; }
  function hms(s) { return s ? String(s).slice(11, 19) : '—'; }
  function curDev() { for (var i = 0; i < S.devices.length; i++) if (String(S.devices[i].id) === String(S.deviceId)) return S.devices[i]; return null; }

  /* Wall-clock "now" in the device's time zone; scan-log timestamps are device-local strings. */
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
  function minusMinutes(ts, mins, date) {
    var d = new Date(ts.replace(' ', 'T') + 'Z');
    if (isNaN(d)) return date + ' 00:00:00';
    d.setUTCMinutes(d.getUTCMinutes() - mins);
    var out = d.toISOString().slice(0, 19).replace('T', ' ');
    return out.slice(0, 10) < date ? date + ' 00:00:00' : out;
  }
  function shiftDate(s, n) { var d = new Date(s + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }

  /* ---------- API (read-only) ---------- */
  function token() { var m = document.cookie.match(/(?:^|;\s*)OMS-Token=([^;]+)/); return m ? decodeURIComponent(m[1]) : ''; }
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
      /* 506 = the account signed in somewhere else; WCS allows one session per account. */
      if (j && (j.code === 506 || j.code === 401)) { S.authLost = true; throw new Error(j.code === 506 ? t('kicked') : t('signIn')); }
      if (!j || j.success === false || (j.code && j.code !== 200)) throw new Error((j && j.message) || 'Request failed');
      return j.data;
    });
  }
  function fetchDevices() {
    return api('POST', '/api/biz/device/getListsByPage', { pageNum: 1, pageSize: 200 }).then(function (d) {
      var all = ((d && d.list) || []).map(function (x) {
        return { id: x.id, name: x.deviceName, product: x.productName || '', warehouseId: x.warehouseId, warehouse: x.warehouseName || '', tz: x.timezone || 'America/New_York', online: x.onlineStatus === 1 };
      });
      var sorters = all.filter(function (x) { return /^SORT/i.test(x.product); });
      return (sorters.length ? sorters : all).sort(function (a, b) { return a.name < b.name ? -1 : 1; });
    });
  }
  function fetchLaneCfg(dev) {
    return api('GET', '/api/biz/sort-grid-config/gridConfig/' + encodeURIComponent(dev.id)).then(function (d) { return d || []; }, function () { return []; });
  }
  /* from: optional 'YYYY-MM-DD HH:MM:SS' lower bound, used by the incremental refresh. */
  function fetchScans(dev, date, from, onProgress) {
    var out = [], seen = {};
    function page(n) {
      return api('POST', '/api/biz/sort-dws-scan/page', {
        warehouseId: dev.warehouseId, deviceId: dev.id, createTimeStart: from || date + ' 00:00:00', createTimeEnd: date + ' 23:59:59',
        initialCode: null, sortTaskId: null, factGrid: null, pageNum: n, pageSize: PAGE_SIZE
      }).then(function (d) {
        var list = (d && d.list) || [], total = (d && d.total) || 0;
        list.forEach(function (r) {
          if (seen[r.id]) return; seen[r.id] = 1;
          out.push({
            id: r.id, t: r.createTime || '', trk: r.cutTrackingNo || '', code: r.initialCode || '', assign: r.assignGrid, fact: r.factGrid,
            res: r.sortResult, err: r.errCode || '', dws: r.dwsReportTime || '', wms: r.reportWmsTime || '', task: r.sortTaskId || ''
          });
        });
        if (total > PAGE_SIZE && onProgress) onProgress(out.length, total);
        if (list.length < PAGE_SIZE || out.length >= total || n >= MAX_PAGES) return out;
        return page(n + 1);
      });
    }
    return page(1);
  }

  /* Sort tasks carry the real carrier and direct of a package. Names look like "(NJF)UPS+RXD" and
   * "(NJF)DIRECTS,(NJF)Roadie_DCA": drop the sub-warehouse prefix and keep the last direct level,
   * which is how the WCS dashboard itself reports them. */
  function parseTask(x) {
    function strip(v) { return String(v || '').replace(/^\s*\([^)]*\)/, '').trim(); }
    var parts = String(x.directNames || '').split(',');
    return { carrier: strip(x.carrierName), direct: strip(parts[parts.length - 1]) };
  }
  /* All tasks of one day that already have a scan (reportStatus 1): one request per 5,000 packages. */
  function fetchTasksBulk(dev, day, into) {
    function page(n) {
      return api('POST', '/api/biz/sort-task/page', {
        warehouseId: dev.warehouseId, deviceId: dev.id, createTimeStart: day + ' 00:00:00', createTimeEnd: day + ' 23:59:59', reportStatus: 1, pageNum: n, pageSize: TASK_PAGE
      }).then(function (d) {
        var list = (d && d.list) || [];
        list.forEach(function (x) { into[String(x.id)] = parseTask(x); });
        if (list.length < TASK_PAGE || n >= 20) return;
        return page(n + 1);
      });
    }
    return page(1);
  }
  function fetchTaskRawById(dev, day, id) {
    return api('POST', '/api/biz/sort-task/page', {
      warehouseId: dev.warehouseId, deviceId: dev.id, createTimeStart: shiftDate(day, -45) + ' 00:00:00', createTimeEnd: day + ' 23:59:59', id: id, pageNum: 1, pageSize: 1
    }).then(function (d) {
      var x = d && d.list && d.list[0];
      return x && String(x.id) === String(id) ? x : null;
    });
  }
  function fetchTaskById(dev, day, id) { return fetchTaskRawById(dev, day, id).then(function (x) { return x ? parseTask(x) : null; }); }

  /* ---------- reject diagnosis ---------- */
  /* A rejected scan usually carries no sort task. Its task is looked up by the tracking numbers that were
   * read, which tells the line the package belongs to and so the lane it should have gone to. */
  function splitCodes(code) { return String(code || '').split(/[,;|\s]+/).filter(Boolean); }
  function isPostal(c) { return /^420\d{5}(\d{4})?$/.test(c); }
  /* Tracking numbers among the scanned barcodes; ZIP barcodes and SKUs are left out.
   * s = 1 when the barcode can only be a carrier label (UPS 1Z, or a long FedEx / USPS barcode); a bare
   * 12-digit number may just as well be a product UPC, so it only counts once a task is found for it. */
  function trackCands(r) {
    var out = [], seen = {};
    function add(v, strict) { if (v && !seen[v]) { seen[v] = 1; out.push({ k: v, s: strict ? 1 : 0 }); } }
    add(String(r.trk || '').toUpperCase(), 1);
    splitCodes(r.code).forEach(function (c) {
      var u = c.toUpperCase();
      if (isPostal(u)) return;
      if (/^1Z[0-9A-Z]{16}$/.test(u)) add(u, 1);
      else if (/^\d{12,34}$/.test(u)) add(/^420/.test(u) && u.length >= 30 ? u.slice(-22) : u.length > 22 ? u.slice(-12) : u, u.length >= 20);   // a 34-digit FedEx barcode ends with the 12-digit tracking number
      else if (/^[0-9A-Z]{10,30}$/.test(u) && /\d{6}/.test(u)) add(u, 0);
    });
    return out.slice(0, 5);
  }
  function taskFull(x) {
    var i = parseTask(x);
    return { id: String(x.id), carrier: i.carrier, direct: i.direct };
  }
  /* The server matches trackingNo as a prefix, so a task only counts when it carries exactly this number. */
  function fetchTaskByTracking(dev, day, trk) {
    return api('POST', '/api/biz/sort-task/page', {
      warehouseId: dev.warehouseId, deviceId: dev.id, createTimeStart: shiftDate(day, -45) + ' 00:00:00', createTimeEnd: day + ' 23:59:59', trackingNo: trk, pageNum: 1, pageSize: 5
    }).then(function (d) {
      var list = (d && d.list) || [], hit = null;
      list.forEach(function (x) {
        if (!hit && String(x.trackingNo || '').toUpperCase() === trk) hit = x;
      });
      return hit ? taskFull(hit) : null;
    });
  }
  /* One batch: c.diag[scanId] = { c: [{ trk, s, task | null }] }. A reject with a task id (1006, 1016) is read by that id;
   * the others are looked up by the tracking numbers that were read. Resolves with how many scans were answered. */
  function resolveRejects(dev, date, c) {
    var todo = c.rows.filter(function (r) { return r.res === 0 && !c.diag[r.id]; }).slice(0, REJ_BATCH), memo = c.trkMemo || (c.trkMemo = {}), done = 0;
    if (!todo.length) return Promise.resolve(0);
    function lookup(trk) {
      if (!memo[trk]) memo[trk] = fetchTaskByTracking(dev, date, trk).then(null, function (e) { delete memo[trk]; throw e; });
      return memo[trk];
    }
    function one(r) {
      var own = String(r.trk || '').toUpperCase(), jobs = trackCands(r).filter(function (k) { return !(r.task && k.k === own); }).map(function (k) {
        return lookup(k.k).then(function (task) { return { trk: k.k, s: k.s, task: task }; });
      });
      if (r.task) jobs.unshift(fetchTaskRawById(dev, date, r.task).then(function (x) { return { trk: own, s: 1, task: x ? taskFull(x) : null }; }));
      return Promise.all(jobs).then(function (list) {
        var seen = {};
        c.diag[r.id] = { c: list.filter(function (k) { if (!k.task) return true; if (seen[k.task.id]) return false; seen[k.task.id] = 1; return true; }) };
        done++;
      }, function () { /* left for the next refresh */ });
    }
    return new Promise(function (resolve) {
      var q = todo.slice(), active = 0;
      function next() {
        if (!q.length && !active) return resolve(done);
        while (active < 4 && q.length) { active++; one(q.shift()).then(function () { active--; next(); }); }
      }
      next();
    });
  }
  /* Fill c.tasks for every sorted scan. Many unknown ids: read whole days in bulk, today first and
   * then back one day at a time, because a package is often sorted days after its task was created.
   * A few unknown ids (new scans since the last refresh): look them up one by one. */
  function resolveTasks(dev, date, c) {
    function unknown() {
      var seen = {}, out = [];
      c.rows.forEach(function (r) { if (r.res === 1 && r.task && !(r.task in c.tasks) && !seen[r.task]) { seen[r.task] = 1; out.push(r.task); } });
      return out;
    }
    if (!unknown().length) return Promise.resolve();
    var sweepPast = !c.sweptAt || Date.now() - c.sweptAt > 10 * 60 * 1000;
    function sweep(back) {
      if (unknown().length <= TASK_LOOKUP_MAX || back > TASK_DAYS_BACK || (back > 0 && !sweepPast)) return Promise.resolve();
      if (back === TASK_DAYS_BACK) c.sweptAt = Date.now();
      return fetchTasksBulk(dev, shiftDate(date, -back), c.tasks).then(function () { return sweep(back + 1); });
    }
    return sweep(0).then(function () {
      var q = unknown().slice(0, TASK_LOOKUP_MAX * 2);
      return new Promise(function (resolve) {
        var active = 0;
        function next() {
          if (!q.length && !active) return resolve();
          while (active < 5 && q.length) {
            (function (id) {
              active++;
              fetchTaskById(dev, date, id).then(function (info) { c.tasks[id] = info; }, function () { /* leave unknown, retried next refresh */ })
                .then(function () { active--; next(); });
            })(q.shift());
          }
        }
        next();
      });
    }).then(function () { c.tasksError = ''; }, function (e) { c.tasksError = (e && e.message) || String(e); });
  }

  /* ---------- aggregation ---------- */
  function activePlan(cfg) {
    var rows = cfg.filter(function (r) { return r.groupStatus === 1; });
    if (!rows.length && cfg.length) { var g = cfg[0].group; rows = cfg.filter(function (r) { return r.group === g; }); }
    var lanes = {};
    rows.forEach(function (r) {
      lanes[r.grid] = { dock: r.dockName || '', carrier: r.carrierName || '', direct: r.directName || '', open: r.status === 1 && !r.disabled };
    });
    return { name: rows.length ? (rows[0].groupName || '') : '', lanes: lanes };
  }
  function zeros() { var a = []; for (var i = 0; i < 24; i++) a.push(0); return a; }
  function laneKey(v) { return v == null ? -1 : v; }

  function carrierColor(name, i) {
    if (!name) return '#98a2b3';
    if (/fedex/i.test(name)) return '#6d28d9';
    if (/ups/i.test(name)) return '#9a6324';
    if (/usps/i.test(name)) return '#2563eb';
    if (/amazon|amzl/i.test(name)) return '#0e9384';
    return ['#2f6bff', '#12b76a', '#0ea5e9', '#d444f1', '#475467'][i % 5];
  }
  /* src: { tasks: {taskId: {carrier, direct} | null}, tasksError } from the device cache. */
  function build(dev, date, allRows, laneCfg, src) {
    var now = nowIn(dev.tz), isToday = date === now.date, cur = isToday ? now.hour : -1;
    var tasks = (src && src.tasks) || {}, usePlan = !!(src && src.tasksError);
    var plan = activePlan(laneCfg || []), hours = [], laneMap = {}, lineMap = {}, carrierMap = {}, errors = {}, sorted = 0, reject = 0, unconf = 0, h, i;
    for (h = 0; h < 24; h++) hours.push({ h: h, sorted: 0, reject: 0, unconf: 0, by: {} });
    function lane(n) {
      if (!laneMap[n]) {
        var c = plan.lanes[n];
        laneMap[n] = { lane: n, dock: c ? c.dock : '', open: c ? c.open : null, inPlan: !!c, sorted: 0, reject: 0, unconf: 0, last: '', byHour: zeros(), lines: {} };
      }
      return laneMap[n];
    }
    /* The line of one sorted scan: its sort task; the active plan only when tasks cannot be read. */
    function lineOf(r, n) {
      var info = r.task ? tasks[r.task] : null;
      if (info) return info;
      if (usePlan && plan.lanes[n]) return { carrier: plan.lanes[n].carrier, direct: plan.lanes[n].direct };
      return { carrier: '', direct: '' };
    }
    Object.keys(plan.lanes).forEach(function (n) { lane(+n); });
    for (i = 0; i < allRows.length; i++) {
      var r = allRows[i]; h = +r.t.slice(11, 13);
      if (!(h >= 0 && h < 24)) continue;
      var l, n;
      if (r.res === 1) {
        n = laneKey(r.fact == null ? r.assign : r.fact);
        sorted++; hours[h].sorted++; l = lane(n); l.sorted++; l.byHour[h]++; if (r.t > l.last) l.last = r.t;
        var info = lineOf(r, n), key = info.carrier + '|' + info.direct, x = lineMap[key];
        if (!x) x = lineMap[key] = { key: key, carrier: info.carrier, direct: info.direct, lanes: {}, sorted: 0, last: '', byHour: zeros() };
        x.sorted++; x.byHour[h]++; x.lanes[n] = (x.lanes[n] || 0) + 1; if (r.t > x.last) x.last = r.t;
        l.lines[key] = (l.lines[key] || 0) + 1;
        var cr = carrierMap[info.carrier];
        if (!cr) cr = carrierMap[info.carrier] = { name: info.carrier, sorted: 0, last: '', byHour: zeros() };
        cr.sorted++; cr.byHour[h]++; if (r.t > cr.last) cr.last = r.t;
        hours[h].by[info.carrier] = (hours[h].by[info.carrier] || 0) + 1;
      } else if (r.res === 0) {
        reject++; hours[h].reject++; l = lane(laneKey(r.fact == null ? 0 : r.fact)); l.reject++; if (r.t > l.last) l.last = r.t;
        errors[r.err || '—'] = (errors[r.err || '—'] || 0) + 1;
      } else {
        unconf++; hours[h].unconf++; if (r.assign != null) lane(r.assign).unconf++;
      }
    }
    var lanes = Object.keys(laneMap).map(function (k) { return laneMap[k]; }).sort(function (a, b) { return a.lane - b.lane; });
    var carriers = Object.keys(carrierMap).map(function (k) { return carrierMap[k]; }).sort(function (a, b) { return (a.name ? 0 : 1) - (b.name ? 0 : 1) || b.sorted - a.sorted; });
    carriers.forEach(function (c, idx) { c.color = carrierColor(c.name, idx); });
    var lines = Object.keys(lineMap).map(function (k) { return lineMap[k]; });
    lines.forEach(function (x) {
      x.laneList = Object.keys(x.lanes).map(Number).sort(function (a, b) { return a - b; });
      x.docks = x.laneList.map(function (n) { return plan.lanes[n] ? plan.lanes[n].dock : ''; }).filter(Boolean);
    });
    /* Lines are listed in lane order (2026-11-28); a line without a lane goes last. */
    function firstLane(x) { for (var j = 0; j < x.laneList.length; j++) if (x.laneList[j] >= 0) return x.laneList[j]; return Infinity; }
    lines.sort(function (a, b) {
      var la = firstLane(a), lb = firstLane(b);
      return (la === lb ? 0 : la < lb ? -1 : 1) || b.sorted - a.sorted || (a.key < b.key ? -1 : 1);
    });

    var firstH = -1, lastH = -1, peakH = -1, activeHours = 0, activeSorted = 0;
    hours.forEach(function (x) {
      if (x.sorted + x.reject + x.unconf === 0) return;
      if (firstH < 0) firstH = x.h; lastH = x.h;
      if (peakH < 0 || x.sorted > hours[peakH].sorted) peakH = x.h;
      if (x.h !== cur) { activeHours++; activeSorted += x.sorted; }
    });
    return {
      isToday: isToday, cur: cur, minute: now.minute, nowHM: pad(now.hour) + ':' + pad(now.minute), plan: plan, hours: hours, lanes: lanes, lines: lines, carriers: carriers,
      lineMap: lineMap, errors: errors, usePlan: usePlan,
      total: sorted + reject + unconf, sorted: sorted, reject: reject, unconf: unconf, firstH: firstH, lastH: lastH, peakH: peakH,
      avg: activeHours ? Math.round(activeSorted / activeHours) : null,
      startH: firstH < 0 ? -1 : firstH, endH: firstH < 0 ? -1 : (isToday ? Math.max(lastH, cur) : lastH)
    };
  }

  /* ---------- local store (IndexedDB) ---------- */
  /* One record per device and day: { key: 'deviceId|date', date, rows, tasks, diag, laneCfg, complete, savedAt }.
   * Every call resolves (never rejects): without IndexedDB the script simply reads everything from WCS. */
  var DB_NAME = 'wcsLiveReport', DB_STORE = 'days', dbPromise = null;
  function db() {
    if (!dbPromise) dbPromise = new Promise(function (resolve) {
      try {
        var rq = indexedDB.open(DB_NAME, 1);
        rq.onupgradeneeded = function () { rq.result.createObjectStore(DB_STORE, { keyPath: 'key' }); };
        rq.onsuccess = function () { resolve(rq.result); };
        rq.onerror = rq.onblocked = function () { resolve(null); };
      } catch (e) { resolve(null); }
    });
    return dbPromise;
  }
  function dbRun(mode, fn, fallback) {
    return db().then(function (d) {
      if (!d) return fallback;
      return new Promise(function (resolve) {
        try {
          var tx = d.transaction(DB_STORE, mode), rq = fn(tx.objectStore(DB_STORE));
          if (mode === 'readonly') { rq.onsuccess = function () { resolve(rq.result == null ? fallback : rq.result); }; rq.onerror = function () { resolve(fallback); }; }
          else { tx.oncomplete = function () { resolve(true); }; tx.onerror = tx.onabort = function () { resolve(fallback); }; }
        } catch (e) { resolve(fallback); }
      });
    });
  }
  function dbGet(key) { return dbRun('readonly', function (st) { return st.get(key); }, null); }
  function dbPut(rec) { return dbRun('readwrite', function (st) { return st.put(rec); }, false); }
  function dbKeys() { return dbRun('readonly', function (st) { return st.getAllKeys(); }, []); }
  function dbClear() { return dbRun('readwrite', function (st) { return st.clear(); }, false); }
  /* Drop device-days older than KEEP_DAYS. */
  function dbPrune() {
    var d = new Date(), cutoff = shiftDate(d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()), -KEEP_DAYS);
    return dbKeys().then(function (keys) {
      var old = keys.filter(function (k) { return String(k).split('|')[1] < cutoff; });
      if (!old.length) return;
      return dbRun('readwrite', function (st) { old.forEach(function (k) { st.delete(k); }); return null; }, false);
    });
  }
  /* A day is final once it is over at the device (with a 15-minute margin for late rows). */
  function dayIsOver(dev, date) {
    var now = nowIn(dev.tz);
    return date < now.date && (date < shiftDate(now.date, -1) || now.hour > 0 || now.minute >= 15);
  }
  function persist(dev, date, c, force) {
    if (!c.loaded || (!force && Date.now() - (c.savedAt || 0) < SAVE_EVERY_MS)) return Promise.resolve();
    var tasks = {}, diag = {};
    c.rows.forEach(function (r) {
      if (r.task && r.task in c.tasks) tasks[r.task] = c.tasks[r.task];
      if (r.res === 0 && c.diag[r.id]) diag[r.id] = c.diag[r.id];
    });
    c.savedAt = Date.now();
    return dbPut({ key: c.key, date: date, rows: c.rows, tasks: tasks, diag: diag, laneCfg: c.laneCfg, complete: !!c.complete, savedAt: c.savedAt });
  }
  function flushAll() {
    S.devices.forEach(function (dev) {
      var c = S.cache[dev.id];
      if (c && c.loaded && c.dirty) { c.dirty = false; persist(dev, c.key.split('|')[1], c, true); }
    });
  }

  /* ---------- load ---------- */
  /* One cache entry per device and day, restored from the local database when there is one.
   *  - A finished day that was saved complete needs no request at all.
   *  - Today: only rows newer than (newest local row - INCR_BACK_MIN minutes) are requested and merged
   *    by id; results and WMS report times arrive up to a few minutes after the scan.
   *  - Right after a restore, on a manual refresh and every CHECK_EVERY-th load, one 1-row request
   *    reads the server's row count for the day; the whole day is re-read only if rows are missing here.
   * opts: { lanes, check, force, onProgress } */
  function fetchDayTotal(dev, date) {
    return api('POST', '/api/biz/sort-dws-scan/page', {
      warehouseId: dev.warehouseId, deviceId: dev.id, createTimeStart: date + ' 00:00:00', createTimeEnd: date + ' 23:59:59',
      initialCode: null, sortTaskId: null, factGrid: null, pageNum: 1, pageSize: 1
    }).then(function (d) { return (d && d.total) || 0; });
  }
  function loadDevice(dev, date, opts) {
    var key = dev.id + '|' + date, c = S.cache[dev.id];
    if (c && c.key !== key && c.loaded && c.dirty) { c.dirty = false; persist(dev, c.key.split('|')[1], c, true); }   // keep what was read for the other day
    if (!c || c.key !== key) c = S.cache[dev.id] = { key: key, rows: [], laneCfg: [], tasks: {}, diag: {}, tasksError: '', loads: 0, loaded: false, restored: false, complete: false, savedAt: 0 };
    var restore = c.restored ? Promise.resolve(false) : dbGet(key).then(function (rec) {
      c.restored = true;
      if (!rec || !rec.rows || c.loaded) return false;
      c.rows = rec.rows; c.tasks = rec.tasks || {}; c.diag = rec.diag || {}; c.laneCfg = rec.laneCfg || []; c.complete = !!rec.complete; c.savedAt = rec.savedAt || 0; c.loaded = true;
      return true;
    });
    return restore.then(function (justRestored) {
      c.source = 'net';
      if (opts.force) { c.complete = false; }
      if (c.complete) { c.source = 'disk'; return c; }
      var over = dayIsOver(dev, date);
      var canMerge = c.loaded && c.rows.length > 0 && !opts.force && !over;
      var check = canMerge && (justRestored || opts.check || (++c.loads % CHECK_EVERY) === 0);
      function fetchAndMerge(incremental) {
        var from = incremental ? minusMinutes(c.rows[0].t, INCR_BACK_MIN, date) : null;
        return fetchScans(dev, date, from, opts.onProgress).then(function (rows) {
          if (incremental) {
            var fresh = {}; rows.forEach(function (r) { fresh[r.id] = 1; });
            rows = rows.concat(c.rows.filter(function (r) { return !fresh[r.id]; }));
          }
          rows.sort(function (x, y) { return x.t < y.t ? 1 : x.t > y.t ? -1 : 0; });
          c.rows = rows; c.loaded = true; c.dirty = true;
        });
      }
      var lanes = opts.lanes ? fetchLaneCfg(dev).then(function (cfg) { c.laneCfg = cfg; }) : Promise.resolve();
      var scans = (check ? fetchDayTotal(dev, date) : Promise.resolve(-1)).then(function (total) {
        return fetchAndMerge(canMerge).then(function () {
          /* Rows that exist on the server but not here (arrived late, or outside the merge window). */
          if (total > c.rows.length) return fetchAndMerge(false);
        });
      });
      return Promise.all([lanes, scans]).then(function () {
        return resolveTasks(dev, date, c);
      }).then(function () {
        c.complete = over;
        var first = !c.savedAt;
        if (first || over) c.dirty = false;
        return persist(dev, date, c, first || over).then(function () { return c; });
      });
    });
  }
  function reload(silent) {
    if (S.tab === 'fleet') return reloadFleet(silent);
    var dev = curDev();
    if (!dev) return;
    var seq = ++S.seq, date = S.date;
    S.loading = true; S.error = ''; S.progress = '';
    if (!silent) { S.model = null; S.rows = []; renderBody(); }
    renderStatus();
    loadDevice(dev, date, {
      lanes: true, check: !silent || !!S.manual, force: !!S.forceFull,
      onProgress: function (n, total) { if (seq === S.seq) { S.progress = fmt(n) + ' / ' + fmt(total); renderStatus(); } }
    }).then(function (c) {
      if (seq !== S.seq) return;
      S.laneCfg = c.laneCfg; S.rows = c.rows; S.tasks = c.tasks; S.diag = c.diag; S.source = c.source; S.updatedAt = new Date(); S.model = build(dev, date, S.rows, S.laneCfg, c);
      setTimeout(function () { runDiag(dev, date, c); }, 0);
    }, function (e) {
      if (seq !== S.seq) return;
      S.error = (e && e.message) || String(e);
    }).then(function () {
      if (seq !== S.seq) return;
      S.loading = false; S.progress = ''; S.manual = false; S.forceFull = false; S.nextAt = Date.now() + S.refreshSec * 1000;
      renderStatus();
      if (S.tab === 'fleet') return;
      if (silent && S.tab === 'log' && S.model) renderLogTable(); else renderBody();
    });
  }
  /* Rejected scans are looked up in the background, batch after batch, while this device and day stay in view;
   * answers are saved with the day, so each rejected scan is only ever looked up once. */
  function runDiag(dev, date, c) {
    if (c.diagBusy || S.authLost) return;
    c.diagBusy = true;
    resolveRejects(dev, date, c).then(function (n) {
      c.diagBusy = false;
      if (!n) return;
      c.dirty = false; persist(dev, date, c, true);
      var inView = S.open && S.cache[dev.id] === c && String(S.deviceId) === String(dev.id) && S.date === date && S.tab !== 'fleet';
      if (inView && S.tab === 'log' && S.model) renderLogTable();
      if (inView) runDiag(dev, date, c);
    }, function () { c.diagBusy = false; });
  }
  /* All sorters: each device's own local "today", three devices at a time. */
  function reloadFleet(silent) {
    var F = S.fleet, seq = ++F.seq, check = !!S.manual, force = !!S.forceFull;
    S.manual = false; S.forceFull = false;
    F.loading = true; F.error = '';
    renderStatus();
    if (!F.list.length) renderBody();
    fetchDevices().then(function (list) {
      if (seq !== F.seq) return;
      S.devices = list;
      var queue = list.slice(), active = 0, done = 0;
      return new Promise(function (resolve) {
        function one(dev) {
          var date = nowIn(dev.tz).date;
          return loadDevice(dev, date, { lanes: false, check: check, force: force }).then(function (c) {
            return { dev: dev, m: build(dev, date, c.rows, [], c), last: c.rows.length ? c.rows[0].t : '', error: '' };
          }, function (e) {
            return { dev: dev, m: null, last: '', error: (e && e.message) || String(e) };
          });
        }
        function next() {
          if (seq !== F.seq) return resolve();
          if (!queue.length && !active) return resolve();
          while (active < 3 && queue.length) {
            active++;
            one(queue.shift()).then(function (item) {
              active--; done++;
              if (seq !== F.seq) return resolve();
              var i, found = false;
              for (i = 0; i < F.list.length; i++) if (String(F.list[i].dev.id) === String(item.dev.id)) { if (item.m || !F.list[i].m) F.list[i] = item; else F.list[i].error = item.error; found = true; }
              if (!found) F.list.push(item);
              S.progress = done + ' / ' + list.length; renderStatus();
              if (S.tab === 'fleet') renderBody();
              next();
            });
          }
        }
        next();
      });
    }, function (e) {
      if (seq !== F.seq) return;
      F.error = (e && e.message) || String(e);
    }).then(function () {
      if (seq !== F.seq) return;
      var ids = {}; S.devices.forEach(function (d) { ids[d.id] = 1; });
      F.list = F.list.filter(function (x) { return ids[x.dev.id]; });
      F.loading = false; F.updatedAt = new Date(); S.progress = ''; S.nextAt = Date.now() + S.refreshSec * 1000;
      renderStatus();
      if (S.tab === 'fleet') renderBody();
    });
  }
  function init() {
    S.error = ''; renderBody();
    fetchDevices().then(function (list) {
      S.devices = list;
      var m = /\/device\/detail/.test(location.pathname) ? new URLSearchParams(location.search).get('id') : null;
      if (m && list.some(function (d) { return String(d.id) === String(m); })) S.deviceId = m;
      if (!curDev()) S.deviceId = list.length ? list[0].id : null;
      if (!curDev()) { S.error = t('noSorter'); renderHeader(); renderBody(); return; }
      S.date = nowIn(curDev().tz).date;
      if (!m) S.tab = 'fleet';
      renderHeader(); reload(false);
    }, function (e) { S.error = (e && e.message) || String(e); renderHeader(); renderBody(); });
  }

  /* ---------- DOM ---------- */
  var host = document.createElement('div');
  host.id = HOST_ID;
  var root = host.attachShadow({ mode: 'open' });
  root.innerHTML = '<style>' + css() + '</style>' +
    '<button class="fab" data-act="open" hidden></button>' +
    '<div class="panel" hidden><div class="hd"></div><div class="tabs"></div><div class="body"></div></div>';
  (document.body || document.documentElement).appendChild(host);
  var $fab = root.querySelector('.fab'), $panel = root.querySelector('.panel'), $hd = root.querySelector('.hd'), $tabs = root.querySelector('.tabs'), $body = root.querySelector('.body');

  function renderFab() {
    $fab.hidden = S.open || !/^\/wcs(\/|$)/.test(location.pathname) || !token();
    $fab.textContent = t('fab');
    $fab.title = t('fabTip');
    placeFab();
  }

  /* ---------- movable button ----------
     The button can be dragged anywhere; its place is kept on this computer as a fraction of the free width / height,
     so it stays on screen when the window is resized. Nothing saved = the default bottom-right corner. */
  var fabPos = null, fabDragAt = 0;
  try { fabPos = JSON.parse(localStorage.getItem(FAB_KEY) || 'null'); } catch (e) { fabPos = null; }
  if (!fabPos || typeof fabPos !== 'object') fabPos = null;
  function placeFab() {
    if (!fabPos || $fab.hidden) return;
    var w = $fab.offsetWidth, h = $fab.offsetHeight, vw = window.innerWidth, vh = window.innerHeight;
    if (!w || !h) return;
    $fab.style.left = Math.round(Math.max(0, Math.min(1, +fabPos.x || 0)) * Math.max(0, vw - w)) + 'px';
    $fab.style.top = Math.round(Math.max(0, Math.min(1, +fabPos.y || 0)) * Math.max(0, vh - h)) + 'px';
    $fab.style.right = 'auto'; $fab.style.bottom = 'auto';
  }
  (function () {
    var start = null, moved = false;
    $fab.addEventListener('pointerdown', function (e) {
      if (e.button) return;
      var r = $fab.getBoundingClientRect();
      /* a finger wobbles more than a mouse, so a touch needs a longer move before it counts as a drag */
      start = { x: e.clientX, y: e.clientY, left: r.left, top: r.top, id: e.pointerId, slop: e.pointerType === 'touch' ? 24 : 6 }; moved = false;
      try { $fab.setPointerCapture(e.pointerId); } catch (err) { /* older browsers */ }
    });
    $fab.addEventListener('pointermove', function (e) {
      if (!start || e.pointerId !== start.id) return;
      var dx = e.clientX - start.x, dy = e.clientY - start.y;
      if (!moved && Math.abs(dx) < start.slop && Math.abs(dy) < start.slop) return;
      moved = true; $fab.classList.add('drag');
      var w = $fab.offsetWidth, h = $fab.offsetHeight, fw = Math.max(1, window.innerWidth - w), fh = Math.max(1, window.innerHeight - h);
      fabPos = { x: Math.max(0, Math.min(fw, start.left + dx)) / fw, y: Math.max(0, Math.min(fh, start.top + dy)) / fh };
      placeFab(); e.preventDefault();
    });
    function end(e) {
      if (!start || e.pointerId !== start.id) return;
      start = null; $fab.classList.remove('drag');
      if (moved) { fabDragAt = Date.now(); try { localStorage.setItem(FAB_KEY, JSON.stringify(fabPos)); } catch (err) { /* private mode */ } }
    }
    $fab.addEventListener('pointerup', end);
    $fab.addEventListener('pointercancel', end);
    window.addEventListener('resize', placeFab);
  })();
  function renderHeader() {
    var dev = curDev(), today = dev ? nowIn(dev.tz).date : '';
    var devOpts = S.devices.map(function (d) {
      return '<option value="' + esc(d.id) + '"' + (String(d.id) === String(S.deviceId) ? ' selected' : '') + '>' + esc(d.name) + (d.online ? '' : ' (offline)') + '</option>';
    }).join('');
    var autoOpts = [[10, '10 s'], [30, '30 s'], [60, '1 min'], [300, '5 min'], [0, t('off')]].map(function (o) {
      return '<option value="' + o[0] + '"' + (S.refreshSec === o[0] ? ' selected' : '') + '>' + esc(o[1]) + '</option>';
    }).join('');
    $hd.innerHTML =
      '<div class="ttl">' + esc(t('title')) + '</div>' +
      (S.tab === 'fleet' ? '' :
      '<label>' + esc(t('device')) + '<select data-bind="device">' + devOpts + '</select></label>' +
      '<label>' + esc(t('date')) +
        '<span class="dt"><button data-act="day" data-n="-1" title="-1">‹</button><input type="date" data-bind="date" value="' + esc(S.date || '') + '" max="' + esc(today) + '">' +
        '<button data-act="day" data-n="1" title="+1"' + (S.date >= today ? ' disabled' : '') + '>›</button></span></label>' +
      '<button class="btn' + (S.date === today ? ' on' : '') + '" data-act="today">' + esc(t('today')) + '</button>') +
      '<label>' + esc(t('auto')) + '<select data-bind="auto">' + autoOpts + '</select></label>' +
      '<button class="btn pri" data-act="refresh">' + esc(t('refresh')) + '</button>' +
      '<span class="status"></span>' +
      '<button class="btn" data-act="lang">' + (S.lang === 'zh' ? 'EN' : '中文') + '</button>' +
      '<button class="x" data-act="close" title="' + esc(t('close')) + '">✕</button>';
    $tabs.innerHTML =
      '<span class="tab' + (S.tab === 'fleet' ? ' on' : '') + '" data-act="tab" data-tab="fleet">' + esc(t('tabFleet')) + '</span>' +
      '<span class="tab' + (S.tab === 'report' ? ' on' : '') + '" data-act="tab" data-tab="report">' + esc(t('tabReport')) + '</span>' +
      '<span class="tab' + (S.tab === 'log' ? ' on' : '') + '" data-act="tab" data-tab="log">' + esc(t('tabLog')) + '</span>';
    renderStatus();
  }
  function renderStatus() {
    var el = $hd.querySelector('.status');
    if (!el) return;
    var fleet = S.tab === 'fleet', loading = fleet ? S.fleet.loading : S.loading, at = fleet ? S.fleet.updatedAt : S.updatedAt, err = fleet ? S.fleet.error : S.error, parts = [];
    if (loading && !(fleet && at)) parts.push(t('loading') + (S.progress ? ' ' + S.progress : '') + '…');
    else if (at) {
      parts.push(t('updated') + ' ' + pad(at.getHours()) + ':' + pad(at.getMinutes()) + ':' + pad(at.getSeconds()));
      if (!fleet) parts.push(fmt(S.rows.length) + ' ' + t('records') + (S.source === 'disk' ? ' · ' + t('cached') : ''));
      if (autoOn()) parts.push(t('nextIn') + ' ' + Math.max(0, Math.ceil((S.nextAt - Date.now()) / 1000)) + 's');
    }
    el.innerHTML = esc(parts.join(' · ')) + (err && (fleet ? S.fleet.list.length : S.model) ? ' <b class="bad">' + esc(err) + '</b>' : '');
  }
  /* Auto-refresh runs only while the panel is open and visible, for today's data, and stops once the session is lost. */
  function autoOn() {
    if (!S.open || S.refreshSec <= 0 || document.hidden || S.authLost) return false;
    return S.tab === 'fleet' ? true : !!(S.model && S.model.isToday);
  }

  function cacheFoot() { return '<div class="foot"></div>'; }
  function renderFoot() {
    var el = $body.querySelector('.foot');
    if (!el) return;
    db().then(function (d) {
      if (!d) { el.textContent = t('cacheOff'); return; }
      dbKeys().then(function (keys) {
        el.innerHTML = esc(t('cacheInfo')) + ': ' + keys.length + ' ' + esc(t('deviceDays')) + ' · ' + esc(t('keptFor')) + ' ' + KEEP_DAYS + ' ' + esc(t('days')) +
          ' · <span class="link" data-act="clearCache">' + esc(t('clearCache')) + '</span>';
      });
    });
  }
  function renderBody() {
    renderBodyInner();
    if (!$body.querySelector('.foot')) $body.insertAdjacentHTML('beforeend', cacheFoot());
    renderFoot();
  }
  function renderBodyInner() {
    if (S.tab === 'fleet') { $body.innerHTML = fleetView(); return; }
    if (!S.model) {
      $body.innerHTML = S.error ? '<div class="msg bad">' + esc(S.error) + '</div>' : '<div class="msg">' + esc(t('loading')) + '…</div>';
      return;
    }
    if (S.tab === 'log') { $body.innerHTML = logFilters() + '<div class="logwrap"></div>'; renderLogTable(); return; }
    var m = S.model, sx = 0;
    [].forEach.call($body.querySelectorAll('.hsync'), function (x) { sx = Math.max(sx, x.scrollLeft); });
    $body.innerHTML = kpis(m) + (m.total ? lineCard(m) + '<div class="two">' + laneCard(m) + rejectCard(m) + '</div>' : '<div class="msg">' + esc(t('noData')) + '</div>');
    if (sx) [].forEach.call($body.querySelectorAll('.hsync'), function (x) { x.scrollLeft = sx; });
  }

  function kpi(label, value, sub, cls) {
    return '<div class="kpi' + (cls ? ' ' + cls : '') + '"><div class="k">' + esc(label) + '</div><div class="v">' + value + '</div><div class="s">' + (sub || '&nbsp;') + '</div></div>';
  }
  function kpis(m) {
    var out = [];
    out.push(kpi(t('inducted'), fmt(m.total), ''));
    out.push(kpi(t('sorted'), fmt(m.sorted), esc(t('rate')) + ' <b>' + pct(m.sorted, m.total) + '</b>', 'ok'));
    var rej = m.reject + m.unconf;
    out.push(kpi(t('rejects'), fmt(rej), pct(rej, m.total) + ' · ' + esc(t('dataRej')) + ' <b>' + fmt(m.reject) + '</b> · ' + esc(t('unconf')) + ' <b>' + fmt(m.unconf) + '</b>', rej ? 'bad' : ''));
    if (m.isToday) {
      var th = m.hours[m.cur].sorted, pace = m.minute >= 10 ? Math.round(th / (m.minute / 60)) : null;
      out.push(kpi(t('thisHour') + ' ' + pad(m.cur) + ':00–' + m.nowHM, fmt(th), pace == null ? esc(t('soFar')) : esc(t('pace')) + ' ≈ <b>' + fmt(pace) + '</b>/h'));
      out.push(kpi(t('lastHour') + (m.cur > 0 ? ' ' + pad(m.cur - 1) + ':00' : ''), m.cur > 0 ? fmt(m.hours[m.cur - 1].sorted) : '—', ''));
    }
    out.push(kpi(t('peak'), m.peakH < 0 ? '—' : fmt(m.hours[m.peakH].sorted), m.peakH < 0 ? '' : pad(m.peakH) + ':00–' + pad(m.peakH + 1) + ':00'));
    out.push(kpi(t('avg'), m.avg == null ? '—' : fmt(m.avg), ''));
    return '<div class="kpis">' + out.join('') + '</div>';
  }
  function card(title, sub, inner, extra) {
    return '<section class="card"><div class="ch"><b>' + esc(title) + '</b><span>' + esc(sub || '') + '</span>' + (extra || '') + '</div>' + inner + '</section>';
  }
  function carrierLabel(name) { return name || t('unknown'); }
  function lineLabel(x) { return [x.carrier, x.direct].filter(Boolean).join(' · ') || t('unknown'); }
  function dot(color) { return '<i class="cd" style="background:' + color + '"></i>'; }
  /* One card: the hourly bar chart is the first row of the line table, so each bar sits exactly above its hour column
     and the table's hour header doubles as the chart axis. Fixed text columns on the left, then 24 equal hour columns. */
  var LEFT_COLS = [150, 48, 86, 62, 60, 128], HOUR_MIN = 32;
  var LEFT_W = LEFT_COLS.reduce(function (a, b) { return a + b; }, 0), GRID_MIN = LEFT_W + 24 * HOUR_MIN;
  function chartRow(m) {
    var max = 1, h, tds = '';
    for (h = 0; h < 24; h++) max = Math.max(max, m.hours[h].sorted + m.hours[h].reject + m.hours[h].unconf);
    for (h = 0; h < 24; h++) {
      var x = m.hours[h], isCur = h === m.cur, n = x.sorted + x.reject + x.unconf, segs = '', tip = pad(h) + ':00–' + pad(h + 1) + ':00' + (isCur ? ' (' + t('partial') + ')' : '');
      m.carriers.forEach(function (c) {
        var v = x.by[c.name] || 0;
        if (!v) return;
        segs = '<i style="height:' + (v / max * 100) + '%;background:' + c.color + '"></i>' + segs;
        tip += ' · ' + carrierLabel(c.name) + ' ' + v;
      });
      tip += ' · ' + t('resFail') + ' ' + x.reject + ' · ' + t('resUnconf') + ' ' + x.unconf;
      tds += '<td class="hr"><div class="col' + (isCur ? ' cur' : '') + '" data-act="hour" data-h="' + h + '" title="' + esc(tip) + '">' +
        '<div class="val">' + (n ? x.sorted : '') + '</div>' +
        '<div class="bar"><i class="un" style="height:' + (x.unconf / max * 100) + '%"></i><i class="rj" style="height:' + (x.reject / max * 100) + '%"></i>' + segs + '</div></div></td>';
    }
    function lg(mark, name, v) { return '<div class="lgr">' + mark + '<span>' + esc(name) + '</span><b>' + fmt(v) + '</b></div>'; }
    return '<tr class="chart"><td class="lgc" colspan="' + LEFT_COLS.length + '">' + lg('<i class="cd rj"></i>', t('lgData'), m.reject) + lg('<i class="cd un"></i>', t('lgEquip'), m.unconf) + '</td>' + tds + '</tr>';
  }
  function ago(m, ts) {
    if (!ts) return '—';
    if (!m.isToday) return hhmm(ts);
    var mins = m.cur * 60 + m.minute - (+ts.slice(11, 13) * 60 + +ts.slice(14, 16));
    var rel = mins < 1 ? t('now') : mins < 60 ? mins + ' ' + t('minAgo') : (mins / 60).toFixed(1) + ' ' + t('hAgo');
    return hhmm(ts) + ' <span class="dim">' + esc(rel) + '</span>';
  }
  /* The lines a lane served today, biggest first; a lane that changed plan shows each line with its count. */
  function laneLines(m, l) {
    if (l.lane === 0) return esc(t('rejectLane'));
    var keys = Object.keys(l.lines).sort(function (a, b) { return l.lines[b] - l.lines[a]; });
    if (!keys.length) {
      var c = m.plan.lanes[l.lane];
      return c ? '<span class="dim">' + esc([c.carrier, c.direct].filter(Boolean).join(' · ') || '—') + '</span>' : '—';
    }
    return keys.map(function (k) { return '<span class="ll">' + esc(lineLabel(m.lineMap[k])) + (keys.length > 1 ? ' <b>' + fmt(l.lines[k]) + '</b>' : '') + '</span>'; }).join('');
  }
  function laneCard(m) {
    var max = 1, rows = '';
    m.lanes.forEach(function (l) { max = Math.max(max, l.sorted + l.reject); });
    m.lanes.forEach(function (l) {
      var n = l.sorted + l.reject, isRej = l.lane === 0, segs = '';
      if (!l.inPlan && !n) return;
      if (isRej) segs = '<i class="rj" style="width:' + (n / max * 100) + '%"></i>';
      else Object.keys(l.lines).sort(function (a, b) { return l.lines[b] - l.lines[a]; }).forEach(function (k) {
        var cr = m.carriers.filter(function (c) { return c.name === m.lineMap[k].carrier; })[0];
        segs += '<i style="width:' + (l.lines[k] / max * 100) + '%;background:' + (cr ? cr.color : '#98a2b3') + '" title="' + esc(lineLabel(m.lineMap[k])) + ' ' + l.lines[k] + '"></i>';
      });
      rows += '<tr class="click' + (isRej ? ' rej' : '') + '" data-act="lane" data-lane="' + l.lane + '">' +
        '<td class="num b">' + (l.lane === -1 ? '—' : l.lane) + '</td>' +
        '<td class="nowrap">' + esc(l.dock || '—') + '</td>' +
        '<td>' + laneLines(m, l) + (l.open === false ? ' <span class="tag">' + esc(t('closed')) + '</span>' : '') + '</td>' +
        '<td class="barcell"><div class="hb">' + segs + '</div></td>' +
        '<td class="num b">' + fmt(n) + '</td>' +
        '<td class="num dim">' + (isRej ? pct(n, m.total) : pct(n, m.sorted)) + '</td>' +
        '<td class="num">' + (m.isToday ? fmt(l.byHour[m.cur]) : '—') + '</td>' +
        '<td class="nowrap">' + ago(m, l.last) + '</td></tr>';
    });
    var head = '<tr><th class="num">' + esc(t('lane')) + '</th><th>' + esc(t('dock')) + '</th><th>' + esc(t('line')) + '</th><th></th><th class="num">' + esc(t('sorted')) +
      '</th><th class="num">' + esc(t('share')) + '</th><th class="num">' + esc(t('thisHour')) + '</th><th>' + esc(t('lastScan')) + '</th></tr>';
    return card(t('byLane'), t('byLaneSub'), '<div class="scroll"><table class="tb">' + head + rows + '</table></div>');
  }
  function rejectCard(m) {
    var keys = Object.keys(m.errors).sort(function (a, b) { return m.errors[b] - m.errors[a]; }), rows = '';
    keys.forEach(function (k) {
      rows += '<tr><td class="b">' + esc(k) + '</td><td>' + esc((ERR[S.lang] || ERR.en)[k] || '') + '</td><td class="barcell"><div class="hb"><i class="rj" style="width:' + (m.errors[k] / m.reject * 100) +
        '%"></i></div></td><td class="num b">' + fmt(m.errors[k]) + '</td><td class="num dim">' + pct(m.errors[k], m.reject) + '</td></tr>';
    });
    if (!rows) rows = '<tr><td class="dim">0</td></tr>';
    return card(t('rejectReasons'), t('dataRej') + ' ' + fmt(m.reject) + ' · ' + t('unconf') + ' ' + fmt(m.unconf), '<div class="scroll"><table class="tb">' + rows + '</table></div>');
  }
  /* The bar chart row, then one block per carrier: a subtotal row and its lines as an hour-by-hour heat map. */
  function lineCard(m) {
    var max = 1, h, head = '', rows = '', tot = zeros();
    m.lines.forEach(function (x) { for (h = 0; h < 24; h++) max = Math.max(max, x.byHour[h]); });
    for (h = 0; h < 24; h++) head += '<th class="hr' + (h === m.cur ? ' cur' : '') + '">' + pad(h) + '</th>';
    function cells(arr, rgb) {
      var s = '';
      for (var j = 0; j < 24; j++) {
        var v = arr[j], a = rgb && v ? 0.1 + v / max * 0.8 : 0, future = m.isToday && j > m.cur;
        s += '<td class="hr' + (j === m.cur ? ' cur' : '') + '"' + (a ? ' style="background:rgba(' + rgb + ',' + a.toFixed(2) + ');color:' + (a > 0.55 ? '#fff' : 'inherit') + '"' : '') + '>' +
          (v || (future ? '' : '<span class="zero">·</span>')) + '</td>';
      }
      return s;
    }
    function rgbOf(hex) { return parseInt(hex.slice(1, 3), 16) + ',' + parseInt(hex.slice(3, 5), 16) + ',' + parseInt(hex.slice(5, 7), 16); }
    function el(cls, text) { return '<td class="el' + (cls ? ' ' + cls : '') + '" title="' + esc(text) + '">' + esc(text) + '</td>'; }
    m.carriers.forEach(function (c) {
      for (h = 0; h < 24; h++) tot[h] += c.byHour[h];
      rows += '<tr class="grp click" data-act="line" data-line="' + esc(c.name + '|*') + '"><td class="b el" title="' + esc(carrierLabel(c.name)) + '">' + dot(c.color) + esc(carrierLabel(c.name)) + '</td><td></td><td></td>' +
        '<td class="num b">' + fmt(c.sorted) + '</td><td class="num b">' + pct(c.sorted, m.sorted) + '</td><td class="el">' + ago(m, c.last) + '</td>' + cells(c.byHour, '') + '</tr>';
      m.lines.filter(function (x) { return x.carrier === c.name; }).forEach(function (x) {
        rows += '<tr class="click" data-act="line" data-line="' + esc(x.key) + '">' + el('sub', x.direct || carrierLabel(x.carrier)) +
          el('num', x.laneList.map(function (n) { return n === -1 ? '—' : n; }).join(', ')) + el('', x.docks.join(', ') || '—') +
          '<td class="num b">' + fmt(x.sorted) + '</td><td class="num dim">' + pct(x.sorted, m.sorted) + '</td><td class="el">' + ago(m, x.last) + '</td>' + cells(x.byHour, rgbOf(c.color)) + '</tr>';
      });
    });
    rows += '<tr class="sum"><td class="b">' + esc(t('total')) + '</td><td></td><td></td><td class="num b">' + fmt(m.sorted) + '</td><td></td><td></td>' + cells(tot, '') + '</tr>';
    var th = '<tr><th>' + esc(t('carrier')) + ' / ' + esc(t('line')) + '</th><th class="num">' + esc(t('lane')) + '</th><th>' + esc(t('dock')) + '</th><th class="num">' + esc(t('sorted')) + '</th><th class="num">' + esc(t('share')) +
      '</th><th>' + esc(t('lastScan')) + '</th>' + head + '</tr>';
    var cg = '<colgroup>' + LEFT_COLS.map(function (w) { return '<col style="width:' + w + 'px">'; }).join('') + new Array(25).join('<col>') + '</colgroup>';
    var note = '<div class="note' + (m.usePlan ? ' bad' : '') + '">' + esc(m.usePlan ? t('taskFail') : t('taskNote')) + '</div>';
    return card(t('lines'), t('linesSub'), '<div class="scroll hsync"><table class="tb heat" style="min-width:' + GRID_MIN + 'px">' + cg + chartRow(m) + th + rows + '</table></div>' + note);
  }

  /* ---------- all sorters tab ---------- */
  function tzShort(tz) {
    try {
      var p = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'short' }).formatToParts(new Date());
      for (var i = 0; i < p.length; i++) if (p[i].type === 'timeZoneName') return p[i].value;
    } catch (e) { /* fall through */ }
    return '';
  }
  function fleetState(x) {
    if (!x.m) return 'off';
    if (x.last) {
      var mins = x.m.cur * 60 + x.m.minute - (+x.last.slice(11, 13) * 60 + +x.last.slice(14, 16));
      if (mins <= 15) return 'run';
    }
    return x.dev.online ? 'idle' : 'off';
  }
  function fleetView() {
    var F = S.fleet;
    if (!F.list.length) return F.error ? '<div class="msg bad">' + esc(F.error) + '</div>' : '<div class="msg">' + esc(t('loading')) + (S.progress ? ' ' + esc(S.progress) : '') + '…</div>';
    var list = F.list.slice().sort(function (a, b) { return (b.m ? b.m.sorted : -1) - (a.m ? a.m.sorted : -1) || (a.dev.name < b.dev.name ? -1 : 1); });
    var T = { total: 0, sorted: 0, rej: 0, thisHour: 0, lastHour: 0, run: 0 }, max = 1, rows = '';
    list.forEach(function (x) {
      if (!x.m) return;
      T.total += x.m.total; T.sorted += x.m.sorted; T.rej += x.m.reject + x.m.unconf;
      T.thisHour += x.m.hours[x.m.cur].sorted; if (x.m.cur > 0) T.lastHour += x.m.hours[x.m.cur - 1].sorted;
      if (fleetState(x) === 'run') T.run++;
      x.m.hours.forEach(function (h) { max = Math.max(max, h.sorted); });
    });
    var stateText = { run: t('running'), idle: t('idle'), off: t('offline') };
    list.forEach(function (x) {
      var m = x.m, st = fleetState(x), now = nowIn(x.dev.tz), spark = '';
      if (m) for (var h = 0; h < 24; h++) spark += '<i class="' + (h === m.cur ? 'c' : '') + '" style="height:' + (m.hours[h].sorted ? Math.max(6, m.hours[h].sorted / max * 100) : 0) + '%" title="' + pad(h) + ':00 · ' + m.hours[h].sorted + '"></i>';
      var rej = m ? m.reject + m.unconf : 0, th = m ? m.hours[m.cur].sorted : 0, pace = m && m.minute >= 10 ? Math.round(th / (m.minute / 60)) : null;
      rows += '<tr class="click" data-act="dev" data-id="' + esc(x.dev.id) + '">' +
        '<td class="nowrap"><span class="st ' + st + '"></span>' + esc(stateText[st]) + '</td>' +
        '<td class="b nowrap">' + esc(x.dev.name) + '</td><td class="dim clipw" title="' + esc(x.dev.warehouse) + '">' + esc(x.dev.warehouse) + '</td>' +
        '<td class="nowrap">' + pad(now.hour) + ':' + pad(now.minute) + ' <span class="dim">' + esc(tzShort(x.dev.tz)) + '</span></td>' +
        (m ? '<td class="num">' + fmt(m.total) + '</td><td class="num b">' + fmt(m.sorted) + '</td><td class="num">' + pct(m.sorted, m.total) + '</td>' +
          '<td class="num' + (rej ? ' badtx' : '') + '">' + fmt(rej) + '</td>' +
          '<td class="num b">' + fmt(th) + (pace ? ' <span class="dim">≈' + fmt(pace) + '/h</span>' : '') + '</td>' +
          '<td class="num">' + (m.cur > 0 ? fmt(m.hours[m.cur - 1].sorted) : '—') + '</td>' +
          '<td class="num">' + (m.peakH < 0 ? '—' : fmt(m.hours[m.peakH].sorted) + ' <span class="dim">' + pad(m.peakH) + ':00</span>') + '</td>' +
          '<td class="nowrap">' + ago(m, x.last) + '</td>' +
          '<td class="nowrap">' + (m.carriers.map(function (c) { return '<span class="ll">' + dot(c.color) + esc(carrierLabel(c.name)) + ' <b>' + fmt(c.sorted) + '</b></span>'; }).join('') || '—') + '</td>' +
          '<td><div class="spark">' + spark + '</div></td>'
          : '<td colspan="10" class="bad">' + esc(t('loadFailed')) + (x.error ? ' · ' + esc(x.error) : '') + '</td>') + '</tr>';
    });
    var head = '<tr><th>' + esc(t('status')) + '</th><th>' + esc(t('device')) + '</th><th>' + esc(t('site')) + '</th><th>' + esc(t('localTime')) + '</th><th class="num">' + esc(t('inducted')) +
      '</th><th class="num">' + esc(t('sorted')) + '</th><th class="num">' + esc(t('rate')) + '</th><th class="num">' + esc(t('rejects')) + '</th><th class="num">' + esc(t('thisHour')) +
      '</th><th class="num">' + esc(t('lastHour')) + '</th><th class="num">' + esc(t('peak')) + '</th><th>' + esc(t('lastScan')) + '</th><th>' + esc(t('carriers')) + '</th><th>' + esc(t('hourlyLocal')) + '</th></tr>';
    var k = '<div class="kpis">' +
      kpi(t('runningNow'), T.run + ' <small>/ ' + list.length + '</small>', '') +
      kpi(t('inducted'), fmt(T.total), '') +
      kpi(t('sorted'), fmt(T.sorted), esc(t('rate')) + ' <b>' + pct(T.sorted, T.total) + '</b>', 'ok') +
      kpi(t('rejects'), fmt(T.rej), pct(T.rej, T.total) + ' ' + esc(t('ofInducted')), T.rej ? 'bad' : '') +
      kpi(t('thisHour'), fmt(T.thisHour), esc(t('soFar'))) +
      kpi(t('lastHour'), fmt(T.lastHour), '') + '</div>';
    return k + card(t('fleetTitle'), t('fleetSub'), '<div class="scroll"><table class="tb fleet">' + head + rows + '</table></div>') +
      (F.error ? '<div class="msg bad">' + esc(F.error) + '</div>' : '');
  }

  /* ---------- scan log tab ---------- */
  function logFilters() {
    var m = S.model, f = S.log, lanes = '', hours = '', lines = '', h;
    m.lanes.forEach(function (l) { if (l.lane >= 0) lanes += '<option value="' + l.lane + '"' + (f.lane === String(l.lane) ? ' selected' : '') + '>' + esc(t('lane')) + ' ' + l.lane + (l.lane === 0 ? ' · ' + esc(t('rejectLane')) : '') + '</option>'; });
    m.carriers.forEach(function (c) {
      var k = c.name + '|*';
      lines += '<option value="' + esc(k) + '"' + (f.line === k ? ' selected' : '') + '>' + esc(carrierLabel(c.name)) + ' (' + fmt(c.sorted) + ')</option>';
      m.lines.filter(function (x) { return x.carrier === c.name; }).forEach(function (x) {
        lines += '<option value="' + esc(x.key) + '"' + (f.line === x.key ? ' selected' : '') + '>&nbsp;&nbsp;' + esc(x.direct || carrierLabel(x.carrier)) + ' (' + fmt(x.sorted) + ')</option>';
      });
    });
    for (h = m.startH; h >= 0 && h <= m.endH; h++) hours += '<option value="' + h + '"' + (f.hour === String(h) ? ' selected' : '') + '>' + pad(h) + ':00–' + pad(h + 1) + ':00</option>';
    function opt(v, label) { return '<option value="' + v + '"' + (f.result === v ? ' selected' : '') + '>' + esc(label) + '</option>'; }
    return '<div class="filters">' +
      '<input type="search" data-bind="q" placeholder="' + esc(t('search')) + '" value="' + esc(f.q) + '">' +
      '<select data-bind="line"><option value="">' + esc(t('allLines')) + '</option>' + lines + '</select>' +
      '<select data-bind="lane"><option value="">' + esc(t('allLanes')) + '</option>' + lanes + '</select>' +
      '<select data-bind="result"><option value="">' + esc(t('allResults')) + '</option>' + opt('1', t('resOk')) + opt('0', t('resFail')) + opt('2', t('resUnconf')) + '</select>' +
      '<select data-bind="hour"><option value="">' + esc(t('allHours')) + '</option>' + hours + '</select>' +
      '<button class="btn" data-act="clear">' + esc(t('clear')) + '</button><span class="grow"></span>' +
      '<button class="btn pri" data-act="csv">' + esc(t('exportCsv')) + '</button></div>';
  }
  function resKind(r) { return r.res === 1 ? '1' : r.res === 0 ? '0' : '2'; }
  /* Carrier and direct of a scan row: its sort task, or the active plan when tasks cannot be read. */
  function rowInfo(r) {
    var info = r.task ? S.tasks[r.task] : null;
    if (info) return info;
    var n = r.fact == null ? r.assign : r.fact, c = S.model && S.model.usePlan ? S.model.plan.lanes[n] : null;
    return c ? { carrier: c.carrier, direct: c.direct } : { carrier: '', direct: '' };
  }
  function rowLine(r) { var i = rowInfo(r); return [i.carrier, i.direct].filter(Boolean).join(' · '); }
  function fill(s, a) { return s.replace(/\{(\d)\}/g, function (_, i) { return a[i]; }); }
  function normName(v) { return String(v || '').replace(/^\s*\([^)]*\)/, '').trim().toUpperCase(); }
  function sameCarrier(a, b) { a = normName(a); b = normName(b); return !!a && !!b && (a === b || a.indexOf(b) >= 0 || b.indexOf(a) >= 0); }
  /* Lanes the lane plans give to a line: in the plan that is active now, and in the other plans. */
  function lanesForLine(info) {
    var cfg = S.laneCfg || [], act = cfg.filter(function (r) { return r.groupStatus === 1; })[0] || cfg[0], d = normName(info.direct);
    var out = { plan: act ? act.groupName || '' : '', active: [], other: [] };
    cfg.forEach(function (r) {
      var names = String(r.directName || '').split(',').map(normName).filter(Boolean);
      if (r.carrierName && info.carrier && !sameCarrier(r.carrierName, info.carrier)) return;
      if (d ? names.indexOf(d) < 0 : names.length > 0) return;
      if (r.group === act.group) out.active.push({ lane: r.grid, open: r.status === 1 && !r.disabled });
      else out.other.push({ lane: r.grid, plan: r.groupName || '' });
    });
    return out;
  }
  /* Everything a diagnosis needs from the day's scans: what the sorter was sorting minute by minute (carriers,
   * and the lane each line went to), each scan's position in time order, and the scans of each tracking number. */
  function secOf(ts) { return +ts.slice(11, 13) * 3600 + +ts.slice(14, 16) * 60 + +ts.slice(17, 19); }
  function buildCtx() {
    var min = {}, pos = {}, trk = {};
    function file(k, r) { if (k) (trk[k] || (trk[k] = [])).push(r); }
    S.rows.forEach(function (r, n) {
      pos[r.id] = n;
      if (r.trk) file(String(r.trk).toUpperCase(), r);
      else if (r.res === 0) trackCands(r).forEach(function (k) { file(k.k, r); });
      if (r.res !== 1) return;
      var i = rowInfo(r), m = +r.t.slice(11, 13) * 60 + +r.t.slice(14, 16), x = min[m] || (min[m] = { car: {}, line: {} });
      x.car[i.carrier] = (x.car[i.carrier] || 0) + 1;
      x.line[i.carrier + '|' + i.direct] = r.fact == null ? r.assign : r.fact;
    });
    return { min: min, pos: pos, trk: trk };
  }
  function ctxAt(ctx, ts) {
    var m = +ts.slice(11, 13) * 60 + +ts.slice(14, 16), car = {}, line = {};
    for (var k = m - REJ_WINDOW_MIN; k <= m + REJ_WINDOW_MIN; k++) {
      var x = ctx.min[k];
      if (!x) continue;
      Object.keys(x.car).forEach(function (c) { car[c] = (car[c] || 0) + x.car[c]; });
      Object.keys(x.line).forEach(function (l) { line[l] = x.line[l]; });
    }
    return { car: car, line: line };
  }
  /* Seconds to the closest other scan. */
  function gapOf(ctx, r) {
    var n = ctx.pos[r.id], a = S.rows[n - 1], b = S.rows[n + 1], me = secOf(r.t), g = Infinity;
    if (a) g = Math.min(g, Math.abs(secOf(a.t) - me));
    if (b) g = Math.min(g, Math.abs(secOf(b.t) - me));
    return g;
  }
  /* Findings for one rejected scan, in plain words: one item per tracking number that was read, each with
   * bits { s: text, bad | ok }. null while the lookup has not come back yet. */
  function diagnose(r, ctx) {
    var d = S.diag && S.diag[r.id];
    if (!d) return null;
    var at = ctxAt(ctx, r.t);
    function laneList(a) { return a.map(function (o) { return o.lane; }).join(', '); }
    /* What else happened to this tracking number that day: sorted later, sorted before, or never. */
    function history(trk, bits, known) {
      var all = ctx.trk[trk] || [], ok = all.filter(function (x) { return x.res === 1; }), later = ok.filter(function (x) { return x.t >= r.t; }), x;
      if (later.length) { x = later[later.length - 1]; bits.push({ s: fill(t('dgLater'), [hms(x.t), x.fact == null ? x.assign : x.fact]), ok: 1 }); }
      else if (ok.length) { x = ok[0]; bits.push({ s: fill(t('dgEarlier'), [hms(x.t), x.fact == null ? x.assign : x.fact]), bad: 1 }); }
      else {
        if (known) bits.push({ s: t('dgNotYet'), bad: 1 });
        var n = all.filter(function (x) { return x.res === 0; }).length;
        if (n > 1) bits.push({ s: fill(t('dgTimes'), [n]) });
      }
    }
    var items = d.c.filter(function (k) { return k.task || k.s; }).map(function (k) {
      var bits = [];
      if (!k.task) { bits.push({ s: t('dgNoTask'), bad: 1 }); history(k.trk, bits, false); return { trk: k.trk, line: '', bits: bits }; }
      var info = k.task, key = info.carrier + '|' + info.direct;
      if (r.err === '1016' && r.assign) {
        bits.push({ s: fill(t('dgMis'), [r.assign]), bad: 1 });
        var g = gapOf(ctx, r);
        if (g <= 2) bits.push({ s: fill(t('dgGap'), [g]), bad: 1 });
      } else {
        var L = lanesForLine(info), open = L.active.filter(function (o) { return o.open; });
        if (open.length) bits.push({ s: t('lane') + ' ' + laneList(open) + ' ' + t('dgOpen') });
        else if (L.active.length) bits.push({ s: t('lane') + ' ' + laneList(L.active) + ' ' + t('dgClosed'), bad: 1 });
        else if (L.other.length) bits.push({ s: fill(t('dgOtherPlan'), [L.plan, L.other[0].plan, laneList(L.other.filter(function (o) { return o.plan === L.other[0].plan; }))]), bad: 1 });
        else bits.push({ s: t('dgNoLane'), bad: 1 });
        var anyLane = L.active.length || L.other.length;
        if (key in at.line) bits.push({ s: fill(t('dgLineRunning'), [at.line[key]]) });
        else if (anyLane) {
          var run = Object.keys(at.car).filter(function (c) { return c && at.car[c] >= 3; });
          if (run.length && !run.some(function (c) { return sameCarrier(c, info.carrier); })) bits.push({ s: fill(t('dgRunning'), [run.join(', ')]), bad: 1 });
        }
      }
      history(k.trk, bits, true);
      return { trk: k.trk, line: [info.carrier, info.direct].filter(Boolean).join(' · '), carrier: info.carrier, direct: info.direct, bits: bits };
    });
    return { items: items, multi: items.length > 1 && (r.err === '1012' || items.filter(function (k) { return k.line; }).length > 1) };
  }
  function diagHtml(r, ctx) {
    var d = diagnose(r, ctx), out = '';
    if (!d) return '<div class="dg dim">' + esc(t('dgPending')) + '</div>';
    if (!d.items.length) out += '<div class="dg"><span class="badtx">' + esc(t('dgNoTrk')) + '</span> <span class="mono">' + esc(splitCodes(r.code).join(' · ') || '—') + '</span></div>';
    if (d.multi) out += '<div class="dg"><span class="badtx b">' + esc(fill(t('dgMulti'), [d.items.length])) + '</span></div>';
    d.items.forEach(function (k) {
      out += '<div class="dg"><span class="mono">' + esc(k.trk) + '</span> → ' + (k.line ? '<b>' + esc(k.line) + '</b> · ' : '') +
        k.bits.map(function (b) { return b.bad || b.ok ? '<span class="' + (b.bad ? 'badtx' : 'oktx') + '">' + esc(b.s) + '</span>' : esc(b.s); }).join(' · ') + '</div>';
    });
    return out;
  }
  function diagText(r, ctx) {
    var d = diagnose(r, ctx), out = [];
    if (!d) return '';
    if (!d.items.length) out.push(t('dgNoTrk') + ' ' + splitCodes(r.code).join(' · '));
    if (d.multi) out.push(fill(t('dgMulti'), [d.items.length]));
    d.items.forEach(function (k) { out.push(k.trk + ' → ' + (k.line ? k.line + ' · ' : '') + k.bits.map(function (b) { return b.s; }).join(' · ')); });
    return out.join(' | ');
  }
  /* The lines a rejected scan belongs to, from its looked-up tasks. */
  function rejLines(r, ctx) {
    var d = r.res === 0 ? diagnose(r, ctx) : null;
    return d ? d.items.filter(function (k) { return k.line; }) : [];
  }
  function filtered() {
    var f = S.log, q = f.q.trim().toLowerCase(), carrierOnly = /\|\*$/.test(f.line) ? f.line.slice(0, -2) : null;
    return S.rows.filter(function (r) {
      if (f.result && resKind(r) !== f.result) return false;
      if (f.hour !== '' && +r.t.slice(11, 13) !== +f.hour) return false;
      if (f.lane !== '' && String(r.fact == null ? r.assign : r.fact) !== f.lane) return false;
      if (f.line) {
        if (r.res !== 1) return false;
        var i = rowInfo(r);
        if (carrierOnly != null ? i.carrier !== carrierOnly : i.carrier + '|' + i.direct !== f.line) return false;
      }
      if (q && (r.trk + ' ' + r.code + ' ' + r.task).toLowerCase().indexOf(q) < 0) return false;
      return true;
    });
  }
  function renderLogTable() {
    var wrap = $body.querySelector('.logwrap');
    if (!wrap) return;
    var list = filtered(), pages = Math.max(1, Math.ceil(list.length / LOG_PAGE));
    if (S.log.page > pages) S.log.page = pages;
    var ctx = buildCtx(), start = (S.log.page - 1) * LOG_PAGE, rows = '', labels = { '1': t('resOk'), '0': t('resFail'), '2': t('resUnconf') }, cls = { '1': 'ok', '0': 'bad', '2': 'warn' };
    list.slice(start, start + LOG_PAGE).forEach(function (r) {
      var k = resKind(r);
      rows += '<tr><td class="nowrap">' + hms(r.t) + '</td><td><span class="pill ' + cls[k] + '">' + esc(labels[k]) + '</span></td><td class="mono">' + esc(r.trk || '—') + '</td>' +
        '<td class="mono clip" title="' + esc(r.code) + '">' + esc(r.code || '—') + '</td><td class="num">' + (r.assign == null ? '—' : r.assign) + '</td>' +
        '<td class="num b' + (r.fact != null && r.assign != null && r.fact !== r.assign ? ' badtx' : '') + '">' + (r.fact == null ? '—' : r.fact) + '</td><td class="nowrap">' + (k === '0' && rejLines(r, ctx).length ? rejLines(r, ctx).map(function (x) { return '<div class="dim">→ ' + esc(x.line) + '</div>'; }).join('') : esc(rowLine(r) || '—')) + '</td>' +
        '<td' + (k === '0' ? ' class="why"' : '') + '>' + (r.err ? '<b>' + esc(r.err) + '</b> ' + esc((ERR[S.lang] || ERR.en)[r.err] || '') : '—') + (k === '0' ? diagHtml(r, ctx) : '') + '</td><td class="nowrap">' + hms(r.dws) + '</td><td class="nowrap">' + hms(r.wms) + '</td><td class="mono dim">' + esc(r.task || '—') + '</td></tr>';
    });
    var head = '<tr><th>' + [t('scanned'), t('result'), t('tracking'), t('code')].map(esc).join('</th><th>') + '</th><th class="num">' + esc(t('assigned')) + '</th><th class="num">' + esc(t('actual')) + '</th><th>' +
      [t('line'), t('error'), t('sortedAt'), t('wmsAt'), t('task')].map(esc).join('</th><th>') + '</th></tr>';
    wrap.innerHTML = '<section class="card"><div class="scroll"><table class="tb log">' + head + (rows || '<tr><td colspan="11" class="dim" style="text-align:center;padding:28px">' + esc(t('noData')) + '</td></tr>') + '</table></div>' +
      '<div class="pager"><span>' + fmt(list.length) + ' ' + esc(t('rows')) + (list.length !== S.rows.length ? ' <span class="dim">(' + fmt(S.rows.length) + ')</span>' : '') + '</span><span class="grow"></span>' +
      '<button class="btn" data-act="page" data-n="-1"' + (S.log.page <= 1 ? ' disabled' : '') + '>' + esc(t('prev')) + '</button><span>' + S.log.page + ' ' + esc(t('of')) + ' ' + pages + '</span>' +
      '<button class="btn" data-act="page" data-n="1"' + (S.log.page >= pages ? ' disabled' : '') + '>' + esc(t('next')) + '</button></div></section>';
  }
  function exportCsv() {
    var dev = curDev(), labels = { '1': 'Sorted', '0': 'Data reject', '2': 'Equipment reject' };
    var lines = [['Scanned time', 'Result', 'Tracking #', 'Scanned code', 'Assigned lane', 'Actual lane', 'Carrier', 'Direct', 'Error code', 'Diagnosis', 'Sorted at', 'Reported to WMS at', 'Task #']], ctx = buildCtx();
    filtered().forEach(function (r) {
      var i = rejLines(r, ctx)[0] || rowInfo(r);
      lines.push([r.t, labels[resKind(r)], r.trk, r.code, r.assign == null ? '' : r.assign, r.fact == null ? '' : r.fact, i.carrier, i.direct, r.err, r.res === 0 ? diagText(r, ctx) : '', r.dws, r.wms, r.task]);
    });
    var csv = lines.map(function (row) { return row.map(function (v) { v = String(v == null ? '' : v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }).join(','); }).join('\r\n');
    var a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' }));
    a.download = 'scan-log_' + (dev ? dev.name : 'device') + '_' + S.date + '.csv';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
  }

  /* ---------- events ---------- */
  function openLog(patch) {
    S.log = { q: '', lane: '', line: '', result: '', hour: '', page: 1 };
    Object.keys(patch).forEach(function (k) { S.log[k] = patch[k]; });
    S.tab = 'log'; renderHeader(); renderBody(); $body.scrollTop = 0;
  }
  root.addEventListener('click', function (e) {
    var el = e.target.closest ? e.target.closest('[data-act]') : null;
    if (!el || el.disabled) return;
    var act = el.getAttribute('data-act');
    if (act === 'open' && Date.now() - fabDragAt < 500) return;
    if (act === 'open') { S.open = true; S.authLost = false; $panel.hidden = false; renderFab(); renderHeader(); if (!S.devices.length) init(); else { if (syncDeviceFromUrl()) S.tab = 'report'; S.date = S.date || nowIn(curDev().tz).date; renderHeader(); renderBody(); reload(S.tab === 'fleet' || !!S.model); } }
    else if (act === 'close') { S.open = false; $panel.hidden = true; renderFab(); flushAll(); }
    else if (act === 'refresh') { S.authLost = false; S.manual = true; if (!S.devices.length) init(); else reload(S.tab === 'fleet' || !!S.model); }
    else if (act === 'clearCache') { dbClear().then(function () { S.cache = {}; S.fleet.list = []; S.forceFull = true; S.model = null; S.rows = []; renderBody(); reload(false); }); }
    else if (act === 'lang') { S.lang = S.lang === 'zh' ? 'en' : 'zh'; savePrefs(); renderFab(); renderHeader(); renderBody(); }
    else if (act === 'tab') {
      S.tab = el.getAttribute('data-tab'); renderHeader(); renderBody(); $body.scrollTop = 0;
      if (S.tab === 'fleet') reloadFleet(true); else if (!S.model && !S.loading && curDev()) reload(false);
    }
    else if (act === 'dev') {
      S.deviceId = el.getAttribute('data-id'); savePrefs(); S.tab = 'report'; S.date = nowIn(curDev().tz).date; S.model = null; S.rows = [];
      S.log = { q: '', lane: '', line: '', result: '', hour: '', page: 1 }; renderHeader(); $body.scrollTop = 0; reload(false);
    }
    else if (act === 'today') { if (curDev()) { S.date = nowIn(curDev().tz).date; renderHeader(); reload(false); } }
    else if (act === 'day') { if (S.date) { S.date = shiftDate(S.date, +el.getAttribute('data-n')); renderHeader(); reload(false); } }
    else if (act === 'hour') openLog({ hour: el.getAttribute('data-h') });
    else if (act === 'lane') openLog({ lane: el.getAttribute('data-lane') });
    else if (act === 'line') openLog({ line: el.getAttribute('data-line') });
    else if (act === 'clear') openLog({});
    else if (act === 'page') { S.log.page += +el.getAttribute('data-n'); renderLogTable(); }
    else if (act === 'csv') exportCsv();
  });
  root.addEventListener('change', function (e) {
    var b = e.target.getAttribute && e.target.getAttribute('data-bind'), v = e.target.value;
    if (b === 'device') { S.deviceId = v; savePrefs(); S.date = nowIn(curDev().tz).date; S.log = { q: '', lane: '', line: '', result: '', hour: '', page: 1 }; renderHeader(); reload(false); }
    else if (b === 'date') { if (v) { S.date = v; renderHeader(); reload(false); } }
    else if (b === 'auto') { S.refreshSec = +v; savePrefs(); S.nextAt = Date.now() + S.refreshSec * 1000; renderStatus(); }
    else if (b === 'lane' || b === 'line' || b === 'result' || b === 'hour') { S.log[b] = v; S.log.page = 1; renderLogTable(); }
  });
  root.addEventListener('input', function (e) {
    if (e.target.getAttribute && e.target.getAttribute('data-bind') === 'q') { S.log.q = e.target.value; S.log.page = 1; renderLogTable(); }
  });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && S.open) { S.open = false; $panel.hidden = true; renderFab(); flushAll(); } });
  document.addEventListener('visibilitychange', function () { if (document.hidden) flushAll(); });
  window.addEventListener('pagehide', flushAll);
  function syncDeviceFromUrl() {
    var id = /\/device\/detail/.test(location.pathname) ? new URLSearchParams(location.search).get('id') : null;
    if (id && String(id) !== String(S.deviceId) && S.devices.some(function (d) { return String(d.id) === String(id); })) { S.deviceId = id; S.date = null; S.model = null; S.rows = []; return true; }
    return false;
  }

  /* One-second tick: countdown text, auto-refresh, and showing the button only on WCS pages. */
  setInterval(function () {
    renderFab();
    if (!S.open) return;
    renderStatus();
    if (autoOn() && !S.loading && !S.fleet.loading && Date.now() >= S.nextAt) reload(true);
  }, 1000);
  renderFab();
  dbPrune();

  /* ---------- styles ---------- */
  function css() {
    return [
      ':host{all:initial}*{box-sizing:border-box}[hidden]{display:none!important}',
      '.fab{position:fixed;right:20px;bottom:20px;z-index:2147483000;height:40px;padding:0 18px;border:0;border-radius:20px;background:#2f6bff;color:#fff;font:600 14px/40px -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;box-shadow:0 6px 18px rgba(47,107,255,.35);cursor:pointer}',
      '.fab:hover{background:#1f58e6}.fab{touch-action:none;user-select:none;-webkit-user-select:none}.fab.drag{cursor:grabbing;box-shadow:0 10px 26px rgba(47,107,255,.5)}',
      '.panel{position:fixed;inset:0;z-index:2147483001;display:flex;flex-direction:column;background:#f3f5f9;color:#1f2733;font:13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;font-variant-numeric:tabular-nums}',
      '.hd{display:flex;flex-wrap:wrap;align-items:center;gap:10px 14px;padding:10px 20px;background:#fff;border-bottom:1px solid #e3e7ee}',
      '.ttl{font-size:17px;font-weight:700;margin-right:6px}',
      '.hd label{display:flex;align-items:center;gap:6px;color:#667085;font-size:12px}',
      'select,input[type=date],input[type=search]{height:30px;padding:0 8px;border:1px solid #d0d5dd;border-radius:6px;background:#fff;color:#1f2733;font:inherit;font-size:13px}',
      '.dt{display:inline-flex;align-items:center;gap:2px}.dt button{width:26px;height:30px;border:1px solid #d0d5dd;border-radius:6px;background:#fff;cursor:pointer;font-size:15px;color:#475467}.dt button:disabled{opacity:.4;cursor:default}',
      '.btn{height:30px;padding:0 12px;border:1px solid #d0d5dd;border-radius:6px;background:#fff;color:#344054;font:inherit;font-size:13px;cursor:pointer;white-space:nowrap}.btn:hover{border-color:#2f6bff;color:#2f6bff}.btn:disabled{opacity:.45;cursor:default}',
      '.btn.on{border-color:#2f6bff;color:#2f6bff;background:#eef3ff}.btn.pri{background:#2f6bff;border-color:#2f6bff;color:#fff}.btn.pri:hover{background:#1f58e6;color:#fff}',
      '.status{flex:1;min-width:160px;text-align:right;color:#667085;font-size:12px}.bad{color:#d92d20}',
      '.x{width:30px;height:30px;border:0;border-radius:6px;background:transparent;font-size:16px;color:#475467;cursor:pointer}.x:hover{background:#f2f4f7}',
      '.tabs{display:flex;gap:4px;padding:0 20px;background:#fff;border-bottom:1px solid #e3e7ee}',
      '.tab{padding:9px 14px;font-size:14px;font-weight:600;color:#667085;border-bottom:2px solid transparent;cursor:pointer}.tab.on{color:#2f6bff;border-color:#2f6bff}',
      '.body{flex:1;overflow:auto;padding:16px 20px 28px}',
      '.msg{padding:60px 0;text-align:center;color:#667085;font-size:14px}',
      '.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-bottom:14px}',
      '.kpi{background:#fff;border:1px solid #e3e7ee;border-radius:10px;padding:12px 14px;min-width:0}.kpi .k{font-size:12px;color:#667085;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.kpi .v{font-size:26px;font-weight:700;line-height:1.25;margin:2px 0}.kpi .s{font-size:12px;color:#667085;line-height:1.35}',
      '.kpi.ok .v{color:#2f6bff}.kpi.bad .v{color:#d92d20}.kpi.warn .v{color:#b54708}',
      '.card{background:#fff;border:1px solid #e3e7ee;border-radius:10px;margin-bottom:14px;min-width:0}',
      '.ch{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 10px;padding:12px 16px 4px}.ch b{font-size:15px}.ch span{font-size:12px;color:#667085}',
      '.lg{margin-left:auto;display:inline-flex;align-items:center;gap:5px}.lg i{width:10px;height:10px;border-radius:2px;margin-left:8px}',
      'i.ok{background:#2f6bff}i.rj{background:#e5484d}i.un{background:#f79009}',
      '.lgr{display:flex;align-items:center;gap:10px;max-width:336px;padding:3px 0}.lgr span{flex:1;color:#475467;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.lgr b{font-weight:600}.lgr .cd{flex:none;margin-right:0}',
      '.heat .chart td,.heat .chart td.hr{padding:10px 0 0;vertical-align:bottom;border-bottom:1px solid #d0d5dd}.heat .chart td.lgc{padding:0 8px 8px}',
      '.col{text-align:center;cursor:pointer}.col .val{height:16px;font-size:11px;font-weight:600;line-height:16px;white-space:nowrap}',
      '.col .bar{height:150px;margin:0 2px;display:flex;flex-direction:column;justify-content:flex-end;background:#f6f8fb;border-radius:3px 3px 0 0;overflow:hidden}.col .bar i{display:block;width:100%}',
      '.col:hover .bar{background:#e9eefb}.col.cur .bar{background:#eef3ff}.col.cur .bar i{opacity:.55}',
      '.two{display:grid;grid-template-columns:minmax(0,2fr) minmax(0,1fr);gap:14px}@media(max-width:1100px){.two{grid-template-columns:minmax(0,1fr)}}',
      '.scroll{overflow-x:auto;padding:4px 8px 10px}',
      '.tb{width:100%;border-collapse:collapse}.tb th{font-size:12px;font-weight:600;color:#667085;text-align:left;padding:7px 8px;border-bottom:1px solid #e3e7ee;white-space:nowrap}',
      '.tb td{padding:7px 8px;border-bottom:1px solid #f0f2f5;vertical-align:middle}.tb tr:last-child td{border-bottom:0}',
      '.num{text-align:right!important;white-space:nowrap}.b{font-weight:600}.dim{color:#98a2b3}.nowrap{white-space:nowrap}.zero{color:#d0d5dd}',
      '.click{cursor:pointer}.click:hover td{background:#f6f8fb}.rej td{color:#b42318}',
      '.barcell{width:36%;min-width:90px}.hb{height:14px;background:#f2f4f7;border-radius:3px;overflow:hidden}.hb i{display:block;height:100%;border-radius:3px}',
      '.tag{display:inline-block;padding:0 6px;border-radius:9px;background:#f2f4f7;color:#667085;font-size:11px}',
      '.heat{table-layout:fixed}.heat td.hr,.heat th.hr{padding:6px 0;text-align:center;font-size:12px;white-space:nowrap;overflow:hidden}.heat th.cur{color:#2f6bff;font-weight:700}.heat td.cur{box-shadow:inset 0 0 0 1px #b9ccff}',
      '.heat td.el{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.heat td.el.num{text-overflow:clip}',
      '.sum td{border-top:2px solid #e3e7ee;background:#fafbfc}',
      '.note{padding:2px 16px 12px;font-size:12px;color:#667085}',
      '.filters{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:12px}.filters input[type=search]{width:280px}.grow{flex:1}',
      '.log td{font-size:12.5px}.log td.why{min-width:360px}.dg{margin-top:2px;font-size:12px;line-height:1.5}.dg .mono{font-size:11.5px}.oktx{color:#067647}.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}.clip{max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.pill{display:inline-block;padding:1px 8px;border-radius:10px;font-size:12px;font-weight:600;white-space:nowrap}.pill.ok{background:#e8f0ff;color:#1f58e6}.pill.bad{background:#fde8e7;color:#b42318}.pill.warn{background:#fef0c7;color:#b54708}.badtx{color:#d92d20}',
      '.cd{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:5px;vertical-align:-1px}.lg b{color:#1f2733;margin-right:2px}.lg .cd{margin-left:8px}',
      '.ll{display:inline-block;margin-right:10px;white-space:nowrap}.ll b{font-weight:600;color:#475467}.hb{display:flex}.hb i{border-radius:0}',
      '.grp td{background:#f7f8fa;border-top:1px solid #e3e7ee}.sub{padding-left:26px!important}.note.bad{color:#d92d20}',
      '.st{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px;background:#98a2b3}.st.run{background:#12b76a;box-shadow:0 0 0 3px rgba(18,183,106,.18)}.st.idle{background:#f79009}',
      '.spark{display:flex;align-items:flex-end;gap:1px;height:30px;width:170px;border-bottom:1px solid #e3e7ee}.spark i{flex:1;background:#9db8ff;border-radius:1px 1px 0 0}.spark i.c{background:#2f6bff}',
      '.fleet td{padding-top:9px;padding-bottom:9px}.clipw{max-width:150px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.kpi small{font-size:15px;font-weight:600;color:#98a2b3}',
      '.foot{margin-top:6px;text-align:center;font-size:12px;color:#98a2b3}.link{color:#2f6bff;cursor:pointer}.link:hover{text-decoration:underline}',
      '.pager{display:flex;align-items:center;gap:10px;padding:10px 16px;border-top:1px solid #f0f2f5;color:#667085;font-size:12px}'
    ].join('');
  }
})();
