# Warehouse userscripts

Two helper scripts for Chrome. Both only **read** data and show it in a panel; they never change anything in WMS or WCS.

| Script | Works on | What you get | Install |
|---|---|---|---|
| WMS 2C Outbound Assistant (view only) | `wms.lecangs.com` | Green **Outbound** button: 2C dashboard, pick priority suggestions, waves, pickers, carrier staffing | [Install](https://raw.githubusercontent.com/conanlee007/warehouse-userscripts/main/wms-2c-outbound-assistant.user.js) |
| WCS Live Report | `app.4docktech.com` | **Live Report** button: hourly sort volume, per-lane and per-line reports | [Install](https://raw.githubusercontent.com/conanlee007/warehouse-userscripts/main/wcs-live-report.user.js) |

## Install (once per computer, about 2 minutes)

1. In Chrome, install **Tampermonkey** from the Chrome Web Store:
   <https://chromewebstore.google.com/detail/tampermonkey/dhdgffkkebhmkfjojejmpbldmpobfkfo>
2. Let Tampermonkey run scripts: open `chrome://extensions`, find Tampermonkey, click **Details**, and turn on **Allow User Scripts**.
   (On an older Chrome without that switch, turn on **Developer mode** at the top right of `chrome://extensions` instead.)
3. Click the two **Install** links in the table above. Each opens a Tampermonkey page; click **Install**.
4. Reload the WMS / WCS page. The button appears at the bottom left. On WMS you can drag the button anywhere.

## Updates

Nothing to do. Tampermonkey checks for a new version about once a day and installs it by itself.
To get an update right away: click the Tampermonkey icon → **Utilities** → **Check for userscript updates**.

## If the button does not show

- Make sure you are signed in to WMS / WCS, then reload the page.
- Click the Tampermonkey icon on that page: the script should be listed and switched on.
- Check step 2 again; without that switch Chrome does not run any script.

---

# 仓库用户脚本（中文说明）

两个 Chrome 辅助脚本，都**只读取**数据并显示在面板里，不会修改 WMS 或 WCS 里的任何东西。

| 脚本 | 用在哪个网站 | 功能 | 安装 |
|---|---|---|---|
| WMS 2C 出库助手（只读版） | `wms.lecangs.com` | 绿色 **Outbound / 出库助手** 按钮：2C 看板、拣货优先级建议、汇波、拣货员、快递投入 | [安装](https://raw.githubusercontent.com/conanlee007/warehouse-userscripts/main/wms-2c-outbound-assistant.user.js) |
| WCS 实时报表 | `app.4docktech.com` | **Live Report / 实时报表** 按钮：每小时分拣量、按格口和按线路的报表 | [安装](https://raw.githubusercontent.com/conanlee007/warehouse-userscripts/main/wcs-live-report.user.js) |

## 安装（每台电脑一次，约 2 分钟）

1. 在 Chrome 里从应用商店安装 **Tampermonkey**：
   <https://chromewebstore.google.com/detail/tampermonkey/dhdgffkkebhmkfjojejmpbldmpobfkfo>
2. 允许 Tampermonkey 运行脚本：打开 `chrome://extensions`，找到 Tampermonkey，点 **详情**，打开 **允许用户脚本（Allow User Scripts）**。
   （旧版 Chrome 没有这个开关时，改为打开 `chrome://extensions` 右上角的 **开发者模式**。）
3. 点上面表格里的两个 **安装** 链接，每个都会打开一个 Tampermonkey 页面，点 **安装**。
4. 刷新 WMS / WCS 页面，按钮出现在左下角。WMS 的按钮可以按住拖到任意位置。

## 更新

不用操作。Tampermonkey 大约每天检查一次新版本并自动安装。
想马上更新：点 Tampermonkey 图标 → **实用工具** → **检查用户脚本更新**。

## 按钮没出现时

- 先确认已登录 WMS / WCS，再刷新页面。
- 在该页面点 Tampermonkey 图标：列表里应该有这个脚本，并且是开启状态。
- 再检查第 2 步；没开那个开关，Chrome 不会运行任何脚本。
