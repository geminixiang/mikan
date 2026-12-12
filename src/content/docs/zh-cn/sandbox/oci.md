---
title: OCI 沙箱
description: 受管理的 OCI 容器与 helper 验证。
---

```bash
# Run mikan with managed per-conversation containers from the image
# published for this mikan version (ghcr.io/geminixiang/mikan-sandbox:<version>);
# mikan pulls it on start
mikan --sandbox=oci

# Or any other image
mikan --sandbox=oci:docker.io/library/debian:trixie-slim
```

如果要自行定制镜像，也可以在本地构建：

```bash
docker build -f deploy/docker/mikan-sandbox.Dockerfile -t mikan-sandbox:latest .
mikan --sandbox=oci:mikan-sandbox:latest
```

这个模式以前叫 `image:<image>`；这种写法在下一个主版本之前仍然可用，并会在启动时输出弃用警告。

特性：

工具在受管理的 OCI 容器里运行。关联的个人凭证不会通过环境变量或文件进入沙箱。

受管理的容器以只读方式挂载主机随包提供的 OCI helper。连接前验证容器实例与 helper，连接密钥通过标准输入而不是命令参数传入。没有预期挂载的旧容器不能启动 helper。由 1.8.x 升级请参阅[升级指南](/upgrade-2.0.0/)。

## 容器引擎

mikan 通过 docker 指令集操作容器，nerdctl（containerd）、Podman、Docker 都接受这套指令。不需要指定引擎：mikan 依序检查 `nerdctl`、`podman`、`docker`，采用第一个 `info` 成功的引擎，并在启动时记录。本页指令中的 `docker` 请换成该引擎。容器属于创建它的引擎，所以如果主机之后启动了另一个引擎（例如登录时启动 Podman machine），会建立新的容器，旧引擎的容器会留着；要固定引擎，在 `~/.mikan/mikan.env` 设置 `CONTAINER_ENGINE`。rootless Podman 需要主机把 cgroup 的 CPU 和 memory controller 委派给用户，macOS 上的 Podman machine 已经委派。

在 macOS 上，每个引擎都是在 VM 里运行 Linux，bind mount 只能挂载 VM 共享的文件夹；请把 workspace 和 `~/.mikan` 放在家目录下。

### 用哪个用户运行 mikan

沙盒容器没有任何 Linux capability，因此容器内的 root 只有在自己是办公室目录的所有者时才能使用该目录。在 Linux 上需要满足其一：

- 用 Docker 或 nerdctl，并以 root 运行 mikan；或
- 用 Podman 这类 rootless 引擎，以任意用户运行 mikan（该用户会被映射为容器内的 root）。

以普通用户搭配 rootful Docker 无法工作：mikan 会移除刚创建的容器，并报告沙盒无法写入办公室。macOS 上引擎的 VM 共享文件时不看所有者，任何用户都可以。

## 升级沙盒镜像

容器替换后，绑定挂载的工作区文件会保留。

1. 升级 mikan 并重启。mikan 启动时会在后台拉取镜像：使用 `--sandbox=oci` 时，拉取为新版 mikan 发布的镜像；使用 `oci:<image>` 时，重新拉取同一个引用，因此 `:latest` 这类会移动的 tag 也会更新。拉取失败会记录警告，办公室继续使用本机镜像。
2. 运行中的容器不会被中断。容器因空闲而停止后，下一条消息会用新镜像替换它（`docker rm` + `docker run`）。
3. 旧的官方镜像上最后一个容器被替换后，mikan 会删除该镜像。你自己构建或打 tag 的镜像不会被动到。

回滚：运行上一个 mikan 版本（或用 `--sandbox=oci:<image>` 指定上一个镜像），让容器再被替换一次。

## 挂载与对话办公室

当前对话的工作区可读写。安装级 `MEMORY.md` 和 `skills/` 只读。其他公开工作区以开始时的只读快照共享，后续修改由下一次工作读取。私有工作区不会共享。

## 容器资源限制

可以在 `settings.json` 中配置每个管理容器的 CPU 和内存限制：

```json
{
  "sandbox": {
    "cpus": "0.5",
    "memory": "512m"
  }
}
```

| 字段             | 说明                           | 示例值           |
| ---------------- | ------------------------------ | ---------------- |
| `sandbox.cpus`   | CPU 核心限制（浮点数字符串）   | `"0.5"`, `"2"`   |
| `sandbox.memory` | 内存限制（Docker memory 格式） | `"512m"`, `"2g"` |

- 创建新容器时，限制直接添加到 `docker run`
- 运行中的容器会在下次 provision 时通过 `docker update` 立即获得新限制，无需重新创建
- 代理可以使用内置 `sandbox` 工具检查或临时设置当前对话的 CPU/内存限制；这些覆盖也会在容器停止时清除
