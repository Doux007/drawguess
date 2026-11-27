# 你画我猜 · 房间号联机版

HTML5 + Capacitor 打包的安卓派对游戏：建房拿 6 位房号，朋友输房号进同一房间，实时同步笔迹、抢答判词、结算排名。

## 目录

```
draw-guess/
├─ client/        前端（纯静态，服务器直接托管，也可浏览器打开）
│  ├─ index.html / styles.css / app.js   六屏 UI 与联机逻辑
│  ├─ board.js    Canvas 画板引擎（逻辑坐标 1000×1250）
│  └─ config.js   服务器地址（打包 APK 时填公网 wss 地址）
├─ server/        Node + ws 房间服
│  ├─ index.js    HTTP 静态托管 + WebSocket 分发
│  ├─ rooms.js    房间/回合状态机/计分/画板日志
│  ├─ judge.js    判词归一化 + 近似提示
│  ├─ words.json  词库（简单120 / 进阶150 / 搞怪80 + 别名表）
│  └─ test-e2e.js 端到端联机自测（23 项断言）
├─ android/       Capacitor 生成的安卓工程
├─ tools/shots.js 无头 Chrome 界面截图脚本
└─ render.yaml / server/Dockerfile  公网部署用
```

## 本机跑起来

```powershell
cd server
npm install
node index.js          # http://localhost:3000
```

浏览器打开 `http://localhost:3000`，开两个窗口（一个用无痕）就能对局：A 建房 → 记下房号 → B 输房号加入 → A 点开始。

同一 WiFi 下手机也能玩：手机浏览器访问 `http://电脑IP:3000`。服务器默认沿用页面主机地址，无需改配置。

## 联机自测

```powershell
cd server
node test-e2e.js       # 需要服务端已在 3000 端口运行
```

覆盖：建房 / 房号进房 / 非房主开局被拒 / 谜底只给画手 / 笔迹与撤销同步 / 猜错广播 / 猜中计分 / 回合结算 / 画手轮换 / 断线重连（分数与座位保留）/ 一局结束排名。

## 打 APK

```powershell
# 1) 把公网地址写进 client/config.js 的 server 字段
# 2) 同步前端到安卓工程
npx cap copy android

# 3) 构建签名包（需 JDK 17 + Android SDK 34）
$env:JAVA_HOME="C:\dev\jdk\jdk-17.0.21.1+2"
$env:ANDROID_HOME="C:\dev\android-sdk"
cd android
.\gradlew.bat assembleRelease
```

产物：`android/app/build/outputs/apk/release/app-release.apk`

签名信息（自签名，仅个人分发）：`android/drawguess.keystore`，alias `drawguess`，密码 `drawguess2026`。**换机重装升级要沿用同一个 keystore，否则会提示签名冲突。**

## 部署公网

`server/Dockerfile` + `render.yaml` 可直接在 Render 免费层跑（Docker 运行时、健康检查 `/health`、自动 TLS，客户端用 `wss://…/ws`）。

Render 免费实例 15 分钟无请求会休眠，用外部定时任务每 5 分钟 GET 一次 `/health` 保活（UptimeRobot / cron-job.org 都行）。

## 协议速查

客户端上行：`hello / create / join / ready / settings / start / draw / guess / chat / next / bye`
服务端下行：`room_state / round_start / word / snapshot / draw / tick / chat / guess_bingo / hint / round_end / game_end / error`

画板 op：`{k:'s'|'p'|'u'|'c'}`，坐标归一化 0–1000 / 0–1250，50ms 合批。
