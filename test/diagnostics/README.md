# 官方 IM 入站顺序诊断

此诊断检查 DSH `0.2.3-alpha.4` 官方 IM 的同聊天读回顺序、来源准入和去重边界。它使用内存存储与虚拟平台接口，不连接飞书，不启动真实模型，也不能证明原生会话在下一模型步消费 Steer。

准备一个独立安装的 alpha.4 官方 IM 及其依赖，将该安装的 `node_modules` 路径传给诊断：

```sh
DSH_IM_TEST_MODULES="<独立安装的 node_modules>" \
  node test/diagnostics/official-im-ingress.mjs --observe
```

脚本只在临时目录中复制官方 IM 的编译文件，临时导出其中已有的内部符号以观察执行顺序；它不会修改安装目录。`--observe` 在观察断言成立时以状态码 `0` 退出，并输出 JSON。对于当前 alpha.4，`earlyAdmissionObserved: false` 表示前一条消息读回期间，同聊天的后续消息尚未经过官方入库。

如需检查后续消息能否提前入库，运行：

```sh
DSH_IM_TEST_MODULES="<独立安装的 node_modules>" \
  node test/diagnostics/official-im-ingress.mjs --check-early-admission
```

当前 alpha.4 的预期状态码为 `1`，表示该条件尚不成立，不是验收通过。输出中的 `status: "fail"` 则表示诊断本身出错。此脚本是手动诊断，不属于 `npm test` 门禁。
