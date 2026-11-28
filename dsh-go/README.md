# dsh-go 版（手机原生界面）

这个目录是给 **dsh-go 手机 App** 的原生插件版本，和仓库根目录的 Cordis 版是两种东西：

| | 仓库根目录（上游） | 这里 `dsh-go/local-gdrive` |
|---|---|---|
| 载体 | Harness Web UI / 桌面端（Cordis bundle） | dsh-go 手机 App 原生界面（Flutter 画） |
| 形态 | 右侧栏标签页 + 设置页 + `google_drive_*` 工具 | 原生面板 + 状态条（App 只画声明和 JSON 视图） |
| 安装 | `dsh plugin --profile web add dsh-google-drive` | `dsh plugin --profile web add <目录>` |
| 代码执行 | 在 Harness 引擎里 | 在 dsh-go 桥接的引擎里 |

## 为什么要有这个版本

上游是 Cordis bundle，它依赖 Harness Web Client 的槽位（右侧栏 tab、Settings 页），
手机 App 的原生界面不认这些槽位，所以装到手机上只会多出几个工具，看不到界面。
dsh-go 原生插件用另一套清单（`package.json` 的 `dshGo`）和视图协议，
所以这里按原生协议重写了面板部分。

## 能做什么

- 面板里浏览 Drive 目录/文件、面包屑返回、搜索；
- 点文件把链接插入输入框（不自动发送）；
- 内置 OAuth（loopback + PKCE），`client_secret.json` 放 `~/.dsh/google-workspace/`，
  refresh token 存同目录 `token.json`（0600）。

## 安装

```sh
cp -r dsh-go/local-gdrive ~/.dsh/dsh-go/plugins/local-gdrive
dsh plugin --profile web add ~/.dsh/dsh-go/plugins/local-gdrive
```

装完在 App 的「全部功能 → 插件」里打开 Google Drive 面板，或在对话详情页的「插件」页签。

## 校验

```sh
node ~/.dsh/skills/dsh-go-plugin/kit/bin/check.mjs ~/.dsh/dsh-go/plugins/local-gdrive --load
```

## 许可证

与上游一致：MIT。
