# 中文会话搜索dsh插件

中文名：中文会话搜索dsh插件。仓库名 dsh-cjk-session-search。

让 DSH 侧边栏的搜索框能搜到**中文内容**。用字面子串匹配替换官方的 FTS5 分词索引，中文、日文、韩文都能命中。

![version](https://img.shields.io/badge/version-0.1.0-blue) ![license](https://img.shields.io/badge/license-MIT-green) ![dsh](https://img.shields.io/badge/DSH-0.2.2--rc.5-4d6bfe)

## 为什么需要它

DSH 自带的会话搜索用 SQLite FTS5，分词器是 `unicode61`。它只按空格和标点切词，而中文没有空格，于是**标点之间的一整段汉字被当成一个 token**。

实测一句话 `用户：这个报错是因为配置文件缺少字段。助手：先补上 model 字段。` 的分词结果：

```
用户 | 这个报错是因为配置文件缺少字段 | 助手 | 先补上 | model | 字段
```

所以查询「配置」「报错」「配置文件」全部 miss，只有输入完整整段才命中。英文和标识符不受影响，因为它们本来就有空格。

这不是配置问题：后端把 `tokenize = 'unicode61'` 写死在建表语句里，官方的 `openAt` 只能开关搜索，换不了分词器。

## 做法

接管 `ctx.sessionQuery` 服务，把两个搜索方法换成字面子串匹配：

- 匹配是不区分大小写的子串包含，任何文字系统行为一致，不需要分词；
- 多词查询要求每个空白分隔的部分都出现；
- 排序按命中次数优先，其次按时间由新到旧，再按文档长度；
- 摘要围绕第一处命中截取。

只重写了 `searchSessions` 和 `searchEvents`。所有精确读取、元数据过滤、标题快照、血缘追踪都从官方 `@deepseek-ai/dsh-session-query` 基类继承，行为不变。

补丁里禁用了 `session-query-sqlite` 并插入自己的 provider，所以**这个插件和依赖官方 FTS5 后端的插件互斥**（例如 dsh-session-workbench）。

## 安装

```sh
dsh plugin --profile <你的 profile> add "link:<克隆下来的目录>"
```

或者把目录路径交给 **插件 → 添加插件**。

装好后重启，侧边栏搜索框直接可用。

## 索引

派生 SQLite 数据库位于 `~/.dsh/session-search.db`，存放提取出的消息文本。可随时删除，下次搜索自动重建。

索引是增量的：会话日志长度变化或持久化修订号移动时才重读。默认只索引对话类型
（`user/message`、`assistant/message`、`tool/call`、`todo/write`）——工具结果占了约一半文本量，
但很少是用户想搜的东西。

每个会话优先用官方验证器回放，拿到权威的表层分类。旧版本写下的日志通不过回放，
改为直接读原始事件提取文本，所以老会话一样能搜。

日志读取走单会话句柄，不走 `readSession`——后者每次调用都会先枚举全部会话再打开目标，
让全量索引退化成 O(n²)。

## 性能

全量重建的瓶颈是解压：817 个会话合计 267MB zstd，解压后 848MB，单线程约 10.2 秒。
因此索引按会话新旧排序、每轮只跑 800ms 就交还控制权：

- 首次搜索 **约 0.8 秒**可用（最近约 200 个会话已就绪）；
- 其余在后台约 11 秒内补完，期间搜索一直可用；
- 之后每次启动只做增量，**约 0.9 秒**；
- 热搜索 **几毫秒**，翻页共享同一次排名。

## 配置

```yaml
- id: cjk-session-search
  config:
    path: !!js dshHomePath('session-search.db')
    defaultLimit: 20
    maxLimit: 100
    snippetChars: 240
    types: ['user/message', 'assistant/message', 'tool/call', 'todo/write']
    warmOnStartup: true
```

## 已知限制

- **结果上限 20 条是宿主编的**。`dsh-api-session-controller` 里写死了 `while (authorized.length <= 20)`，
  插件返回更多也没用。看到「仅显示前 20 条结果」时，换个更具体的词。
- **与官方 FTS5 后端互斥**。本插件禁用了 `session-query-sqlite`，任何直接依赖它的功能都要换成这个 provider。
- 子串扫描会读全部索引行，语料越大单次查询越慢。当前规模（约 48M 字符）中文查询在 150ms 左右。
- 匹配是字面的：没有模糊匹配、词干还原或同义词扩展。
- 索引存放提取后的消息文本，是会话日志的派生物，会占用额外磁盘。

## 卸载

移除插件后官方 `session-query-sqlite` 恢复挂载（其 `openAt` 为 `never`，即搜索关闭），
侧边栏回到「只能搜标题」的原状。索引库可删。

## 许可

MIT，见 [LICENSE](LICENSE)。
