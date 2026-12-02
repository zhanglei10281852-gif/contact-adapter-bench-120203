# 断续触点下的工具适配与检验槽交班

接头和触点均为虚拟，interval 半开。OR 报告含合成通道独立定义。mounted 和 detached 记录实际装卸。resetRead 只清仪表显示。 pOnly 是接通单点测试接头获得的 p 读数，可用于早先窄用途。

资料目录 inputs 包含 case.json。资料入口只检查文件和 JSON 外层格式。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。
