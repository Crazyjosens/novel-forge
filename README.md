# Novel Forge

Novel Forge 是面向 DeepSeek Harness 的本地优先小说生产插件（v0.2.0，S3 阶段）。它提供「续写（仅私下）」「新书（原创新书）」「作品与检查」入口，并在独立数据目录中管理不可变版本、跨进程锁、备份恢复与作品类型守卫。

## 文档

- [功能与数据说明](docs/DETAIL.md)
- [第三方声明](THIRD_PARTY_NOTICES.md)

## 使用提示

- 数据目录默认位于插件目录旁的 `novel-forge-data`，可用 `NOVEL_FORGE_DATA_DIR` 覆盖。
- 可用 `NOVEL_FORGE_LEGACY_PLUGIN_DIR`、`NOVEL_FORGE_LEGACY_NOVEL_DIR`、`NOVEL_FORGE_LEGACY_SOURCE_FILE` 指定禁止写入的旧插件目录、旧作品目录和原书文件名。
- 运行依赖为 Node.js 与 DeepSeek Harness；仓库内已固定 oh-story 只读资产，不安装第三方 npm 运行时依赖。
- 测试、探针与本地迁移脚本不随本仓库分发。

## 许可

MIT，见 [LICENSE](LICENSE)。
