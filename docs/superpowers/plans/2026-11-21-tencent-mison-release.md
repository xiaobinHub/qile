# 乐乐成长腾讯云发布计划

**目标**　将 `codex/strategy-booking` 和发布准备提交快进合并到 `main`，从同一个提交发布家长端、管理端、插件运行服务及美森约课 `1.1.30`。

**部署方式**　GitHub `main` → 主应用与美森独立制品 → 腾讯云独立版本目录 → 原子切换 `current` → 插件独立部署。美森需要平台 API 1.3、前端 API 1.1，宿主先于插件升级。

## 生产执行结果

北京时间 **2026-11-21 17:42:26** 完成切换并通过服务器验收。GitHub `main` 与生产标签 `prod-20261121-e544e1e` 都指向 `e544e1efd6dcbb48f3ba537fddbd93ea32b37360`。生产主应用目录为 `/opt/lele-growth/releases/20261121-e544e1e`，美森活动版本为 **1.1.30**。

- 家长端、管理端和插件运行服务均 active，重启计数为 0。自然解析及固定腾讯云地址各通过 38 项公网检查。
- 核心 v6、插件 v3，未执行迁移。切换前后的业务数据摘要一致，已核对安装、配置、凭据及外部操作记录。生产自动约课策略记录和启用数均为 0，验活使用只读检查与 worker 健康探针。
- 最终数据库备份位于服务器私有目录 `/var/lib/lele-growth/release-backups/20261121-mison-release/before.dump`，归档校验通过，含 42 张表。生产回退入口为服务器私有运维目录中的 `activate.py rollback`，回退预览已通过。
- 本地执行证据位于 `output/operations/tencent-release-20261121/`，包括 `activation.json`、`restore-verification.json` 和两份公网验证报告。浏览器全套脚本的已知覆盖缺口见下文。

## 2026-11-21 核对基线

| 项目 | 实测结果 |
| --- | --- |
| GitHub 与本地 `main` | `7df50aefbea465c96c302cabfa73a7570f2a6174`，候选快进推送预演通过 |
| 本地功能分支 | `24617c11e3467d3427fbf2b81f20328f83381201`，领先 5 个提交，隔离 worktree 快进演练通过 |
| 腾讯云宿主 | `/opt/lele-growth/releases/20261107-8698661`，家长端、管理端、运行服务均 active，三个进程的实际工作目录一致 |
| 腾讯云美森 | 活动版本 `1.0.36`，状态 `ready`，磁盘保有该版本。只读统计时自动约课策略记录和运行中的美森任务均为 0 |
| 公网 | [家长端健康](https://chenqile.cn/api/health)、[管理端健康](https://admin.chenqile.cn/api/health) 均返回 200，数据库就绪，平台 API 1.2、前端 API 1.1 |
| 数据库 | 核心 v6、插件 v3，维护预览的待更新字段、表和迁移均为空 |
| 服务器资源与备份工具 | 剩余磁盘约 61 GiB，PostgreSQL 18 的 `pg_dump` 和 `pg_restore` 可用，历史回退点 `cdncpu2-before.dump` 的归档目录可读 |

本轮准备工作在隔离 worktree 和本机独立 PostgreSQL 测试实例内完成，生产核对走现有 HTTPS 和只读运维入口。验收使用合成数据及美森 HTTP fixture。

## 1. 固定可发布候选

- [x] 核对远端主分支、提交范围和快进条件。候选涉及宿主 Bridge、运行调度、家长端加载器，以及美森自动约课、通知和失败重试。没有数据库 SQL 或依赖清单变更。
- [x] 从功能提交重建家长端、管理端和美森。刷新管理端清单、HTML 及哈希资源，修正 Prettier 和输入字号规范问题。
- [x] 固定本地候选 `codex/release-prep-20261121` 的 `e544e1efd6dcbb48f3ba537fddbd93ea32b37360`。该候选在功能分支之上增加一个发布准备提交，包含两处测试断言更新。
- [x] 生成宿主与美森正式用途的制品和 SHA-256。两包来源一致，归档内逐文件摘要已核验，美森包携带 Python SDK 1.1.2。
- [ ] 按下方验收记录复核仍未覆盖的浏览器路径。候选源码或测试变动后更新提交、验收证据与制品来源。

制品、摘要和日志在仓库的 `output/operations/tencent-release-20261121/preflight/`。

| 制品 | 已验证文件数 | SHA-256 |
| --- | --- | --- |
| `lele-growth-20261121-092911-e544e1e.tar.gz` | 96 | `6973d9c9842b7935e2bbf15aff4b4e19500420f2cb841f4eecf50f3a8fa28bbd` |
| `mison-booking-1.1.30.tar.gz` | 24 | `43239fefdd708fb633df2054bb66aac012790f5a031d36b6a6d2a5799232d0d1` |

| 验收 | 结果 |
| --- | --- |
| 构建、格式、字号、类型与领域测试 | 已通过 |
| 后端全量回归与复验 | 首轮 554 项有 1 项失败，Bark 文案日期已改为月/日，测试仍匹配完整日期。已更新断言，Bark、部分预约核对、备用课时重试和停止保护等 5 项候选专项复验均通过 |
| 浏览器专项 | 主应用 56 项、美森设置 14 项和插件管理 UI 通过。Chromium 和 WebKit 的老师切换和 iPad 触控用例通过。iPad 记录了 Radix 开发模式的 `flushSync` 警告 |
| 自动约课旧版全套浏览器脚本 | 仍有超时，已确认部分用例等待当前界面已移除的“刷新排班”控件，需按现有界面重验运行看板、启动/停止及日志路径 |
| 手工约课全套浏览器脚本 | 候选和当前 `main` 都在模拟停用插件、等待卸载处超时，需用当前插件刷新入口重验，当前记录未覆盖超时之后的场景 |
| 插件平台浏览器脚本 | 测试准备固定查找 `growth-notes` 1.0.0，源码生成 1.0.1，脚本止于 fixture 准备。发布范围为美森，已有真实美森制品的独立升级及回退演练 |
| 本地真实制品演练 | 隔离 PostgreSQL 上旧宿主启动，美森 1.0.36 安装运行，切到平台 1.3 宿主后升级 1.1.30 并回退 1.0.36，旧宿主和 worker 恢复健康 |

```sh
npm run check:format
npm run check:typography
npm run test:domain
node tests/domain/mison_check_window.cjs
npm run check:mison
npm run build
npm run test:backend
npm run test:browser
npm run test:plugins:ui
npm run test:mison:settings
npm run test:mison:ui
npm run test:ipad
AUTO_BOOKING_ACCEPTANCE=1 node tests/browser/mison_frontend_acceptance.cjs
git diff --check
.venv/bin/python scripts/package_release.py
.venv/bin/python scripts/package_plugin.py --plugin mison-booking
```

重点复验未开启策略时调度器不发起预约、同组部分成功后安全核对和备用课时重试、教师档期切换、Bark 设置和旧版手工预约。用测试浏览器分别复验 Chromium 和 WebKit 的 iPad 流程。全部制品检查以干净的 Git 工作区为输入。

## 2. 合并主分支

- [x] 获取最新远端 `main`，比较本地主分支和远端主分支，用 `git merge-base --is-ancestor origin/main codex/release-prep-20261121` 重验快进条件。远端如有新提交，先集成并重跑验收。
- [x] 在干净工作区检出 `main` 并执行 `git merge --ff-only codex/release-prep-20261121`，使用 `git push origin main` 推送。核对 `git ls-remote origin refs/heads/main` 的 SHA 与两个制品清单完全相同。本计划位于原工作区，正式构建和打包可继续使用隔离工作区。
- [x] 以该 SHA 创建独立的服务器版本目录 `/opt/lele-growth/releases/20261121-<短 SHA>`。若实际执行日期变化，使用切换当天北京时间。

## 3. 准备腾讯云候选和恢复点

- [x] 对照 [上次生产发布记录](../../update-release-2026-11-07.md) 的最后一节，以及本机 `output/operations/tencent-cdn-cpu-20261107/{prepare,activate,rollback}.py`。历史脚本固定了旧提交、版本及备份名，执行前为本次重新生成对应参数和断言。
- [x] 仅向服务器私有运维目录上传两个经核验的 tar.gz 和摘要。在服务器复验 SHA-256 和文件清单，用上一版 Python 创建独立虚拟环境，沿用其依赖版本并执行 `uv pip check`。将上一版的哈希静态资源补齐到候选目录，验证同名文件内容一致。
- [x] 从候选执行 `deploy/manage.py upgrade-plugins --config /etc/lele-growth/production.json` 的只读预览，确认核心 v6、插件 v3 和三个待更新列表为空。检查既有运行服务的 CPU 委托及限制。
- [x] 在服务器生成私有数据库原生备份和配置、插件目录恢复点，记录摘要。在独立 PostgreSQL 18 实例恢复正式备份，核对 42 张表及业务摘要，验证新旧宿主的读取、升级预览和回退包。美森完整升降级在本机隔离库演练，生产新插件通过 worker 健康检查。
- [x] 对照候选 runtime 的 `/ready` 响应和插件部署预览，确认平台 API 1.3、前端 API 1.1、版本相容和目标库。预览入口和回退命令见 [插件独立部署说明](../../plugins/deployment.md)。

## 4. 切换与生产验收

- [x] 发布窗口开始前检查当前版本、插件部署状态及在途任务。暂停三个服务，生成最终一致性备份并验证 `pg_restore --list`，记录核心业务数据和美森安装、绑定、配置的摘要。
- [x] 原子切换 `current` 至候选。启动插件运行服务，检查实际进程目录及私有 `/ready` 的平台 API 1.3、前端 API 1.1。美森升级和数据校验完成后启动家长端和管理端，两端健康检查通过。
- [x] 用候选的 `deploy/plugins.py deploy --config /etc/lele-growth/production.json --package <服务端美森制品路径>` 预览，核对从 `1.0.36` 升到 `1.1.30` 且 `compatible=true`，再用当次预览的 `targetId` 执行 `--apply --confirm`。检查活动版本、worker 健康和安装数据。
- [x] 检查两域 HTTPS、页面与哈希资源、匿名鉴权、三个服务进程目录、重启计数及错误日志。核对自动约课默认停止和无预约调用，以读取状态和日志完成生产验收。确认后记录生产标签 `prod-<北京时间日期>-<短 SHA>`、制品摘要、备份路径和切换时间。

## 5. 回退

- [ ] 宿主切换失败且旧插件仍活动时，原子恢复 `current` 到 `/opt/lele-growth/releases/20261107-8698661`，重启三个服务并检查健康。
- [ ] 美森 1.1.30 已激活且必须回退时，在平台 1.3 的候选宿主仍运行时，执行 `deploy/plugins.py rollback --config /etc/lele-growth/production.json --plugin mison-booking --version 1.0.36` 的预览和目标确认。待 1.0.36 恢复为活动版本，再切回旧宿主。若插件回退失败，先保留兼容的 1.3 宿主并核对部署状态。
- [ ] 应用层回退使用当前 v3 数据库，保留上线后写入的业务及外部操作回执。生产备份作为灾难恢复点保存于服务器私有目录。
