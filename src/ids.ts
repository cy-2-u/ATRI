import { randomBytes } from 'node:crypto';

/** 她的世界里一切东西的 id：事件、记忆、心事、约定、墙上的便签、轮次。
 *  十六位十六进制。此前用 UUID——它会被模型看到并抄写（sources、expressed、
 *  read_wall 的 id），三十六个字符在分词器里是二十多个 token，一次调用
 *  几十个 id 就是上千 token，小模型抄起来还容易错一位：引用错了 id 的
 *  工具调用整个白跑。十六位有 64 比特，碰撞可以忽略。旧库里的 UUID 照常有效。 */
export const shortId = (): string => randomBytes(8).toString('hex');
