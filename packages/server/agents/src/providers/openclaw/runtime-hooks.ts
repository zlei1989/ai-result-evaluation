/**
 * openclaw 的测试注入点（形状由 `AgentRuntime.openclawGateway` 承载）。
 *
 * 为什么走运行时上下文而不是 `provider.runtimeHooks`：host 是**模块级池**，一次 run 拿到的
 * 只是池里的一格；把工厂挂在 provider 对象上会让「池」与「provider」两处各持一份生命周期。
 * 运行时上下文只回答「默认实现换不换」这一件事，池仍然是池。
 */
import { getAgentRuntime } from '../../runtime';
import type { OpenClawBinary } from './binary';
import type { OpenClawHost } from './gateway-host';
import type { OpenClawEnvironment } from './gateway-config';
import type { OpenClawGatewayClient, OpenClawGatewayClientOptions } from './gateway-client';

/** 可替换的三处：可执行文件解析、客户端构造、host 启动（测试一般只换前两处） */
export interface OpenClawRuntimeHooks {
  resolveBinary?: () => OpenClawBinary;
  createClient?: (options: OpenClawGatewayClientOptions) => OpenClawGatewayClient;
  /** 端口分配（测试给固定端口，避免真实监听） */
  allocatePort?: () => Promise<number>;
  /** 整只 host 的构造（一致性夹具走它，完全不起子进程） */
  startHost?: (env: OpenClawEnvironment, key: string, hostDir: string) => Promise<OpenClawHost>;
}

/** 读当前注入；生产路径上永远是空对象 */
export function getOpenClawRuntimeHooks(): OpenClawRuntimeHooks {
  const raw = getAgentRuntime().openclawGateway;
  return typeof raw === 'object' && raw !== null ? raw as OpenClawRuntimeHooks : {};
}
