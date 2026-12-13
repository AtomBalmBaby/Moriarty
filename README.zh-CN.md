# Moriarty

Moriarty 是面向 Visual Studio Code 和 VSCodium 的独立 AI 软件工程助手，采用 MIT 许可证。项目最初源于 Moriarty 的分支，现专注于可靠的智能体执行、开发者控制以及自主选择 AI 模型。

[英文主文档](README.md) 提供最新的安装说明、功能介绍、模型提供商配置及开发指南。完整中文译文将随文档的发展逐步更新。

## 安装

```sh
git clone https://github.com/AtomBalmBaby/Moriarty.git
cd Moriarty
npm ci
npm run vscode:package
```

在编辑器中使用从 VSIX 安装扩展的功能，安装生成的 `moriarty.vsix` 文件。有关运行要求和兼容性，请参阅[主文档](README.md)。

## 许可证与致谢

Moriarty 采用 [MIT 许可证](LICENSE)，保留现有的版权和许可证声明。感谢 Richard Macarthy 及 [Twinny](https://github.com/twinnydotdev/twinny) 的贡献者为本独立项目奠定的基础。
