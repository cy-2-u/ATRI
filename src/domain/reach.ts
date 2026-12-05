/** 她和他之间那扇门：此刻能不能主动开口，是事实不是心情。心跳让她
 *  活着（世界在走、手上有事、心事在长），说话只是其中一种可能——
 *  开口要有门，门的开合由这里按事实判定，材料与运行时的闸读同一份。 */

/** 微信的回复额度：他每说一句话给她十条（线上实测——第十一条起全部
 *  被拒，直到他再开口）。这是微信给的接口的规矩，不是她的性格。 */
export const WECHAT_QUOTA = 10;
/** 他没回，她最多单方面开几轮口：连着四轮没人接，再发就是对着空气刷屏。 */
const UNANSWERED_TURNS = 4;
/** 他多半在睡的钟点（本地分钟，左闭右开）：没有正事不出声。她一点才睡，
 *  睡前那一小时想说就说——熬夜的人给恋人发一句「还不睡」是常事。 */
const NIGHT = { start: 60, end: 8 * 60 } as const;
/** 额度所剩无几：材料里提醒她省着说，免得话说一半被平台截断。 */
const SCARCE = 3;

export interface ReachFacts {
  now: number;
  /** 她所在时区的当天分钟数。 */
  minuteOfDay: number;
  /** 他上次说话的时刻；没聊过就是 undefined。 */
  lastReceivedAt?: number;
  /** 自他上次说话以来她送达的气泡数。 */
  bubbles: number;
  /** 其中单方面开口的轮数（他没回、她还在说的那些）。 */
  turns: number;
  /** 自他上次说话以来微信拒过她的消息（额度用尽）。 */
  rejected: boolean;
  /** 短信通道可用：门关着时另一条能到他手机上的路。 */
  sms: boolean;
  /** 他有话没被接住（最后一条对话是他说的）。 */
  pendingReply: boolean;
  /** 回他的那一轮已经排上（chat 任务在队里）：接话是它的事。 */
  replyQueued: boolean;
  /** 到点的约定与惦记的事（已渲染的文案）。 */
  due: string[];
}

export interface Reach {
  door: 'open' | 'closed';
  /** 微信还放行几条。 */
  left: number;
  /** 这一拍她可不可以主动开口。 */
  maySpeak: boolean;
  /** 有一件现在就该让他知道的事（没接完的话、到点的约定）。 */
  urgent: boolean;
  /** 给她看的事实，一句话。 */
  note: string;
}

export function reach(f: ReachFacts): Reach {
  const left = f.rejected ? 0 : Math.max(0, WECHAT_QUOTA - f.bubbles);
  const door = left > 0 ? 'open' : 'closed';
  // 他的话没接、而回话已经排上：下一轮就是它（睡前留言被折到醒来后，
  // 醒来首拍的 beat 先跑）——这一拍不另起话头，否则同一条消息回两遍。
  const answering = f.pendingReply && f.replyQueued;
  // 正事只看门：话必须送到。chat 轮没能回上的话由这一拍接住；到点的
  // 约定同理。闲话只看两件事——他没被单方面说太多轮、不是深夜。额度
  // 还剩几条不拦她：平台自己的十条就是墙，墙内想说就说（想找他的人
  // 不会先算自己还剩几句）。
  const night = f.minuteOfDay >= NIGHT.start && f.minuteOfDay < NIGHT.end;
  const urgent = (f.pendingReply && !f.replyQueued) || f.due.length > 0;
  const maySpeak =
    door === 'open' && !answering && (urgent || (f.turns < UNANSWERED_TURNS && !night));
  return {
    door,
    left,
    maySpeak,
    urgent,
    note: answering
      ? '他刚说的话你还没回，回话马上就到：这一拍不用另起话头。'
      : describe(f, door, left, urgent, maySpeak, night),
  };
}

function describe(
  f: ReachFacts,
  door: Reach['door'],
  left: number,
  urgent: boolean,
  maySpeak: boolean,
  night: boolean,
): string {
  const closed = '微信的门关着：他上次说话给的回复额度用完了，主动消息发不出去，他开口才会重新开';
  if (door === 'closed')
    return `${urgent ? '有话现在就该对他说，可' : ''}${closed}${
      f.sms ? '；真要紧的事可以走短信（会响，深夜别发）' : ''
    }。`;
  if (night) return '现在是深夜，他多半在睡：没有正事别出声，想说的话留到白天。';
  if (urgent) return `微信的门开着（他上次说话后还剩 ${left} 条回复额度），这件事现在可以跟他说。`;
  if (!maySpeak)
    return `他已经 ${f.turns} 轮没回你了：微信还留着 ${left} 条额度，再发就是单方面刷屏，把话留到他开口。`;
  if (left <= SCARCE)
    return `微信的门开着，但回复额度只剩 ${left} 条了（他一开口才重新有）：有话一句说完，没有想说的就留到他开口。`;
  return `微信的门开着（他上次说话后还剩 ${left} 条回复额度）：想说就说，一句就够；没有想说的就不说。`;
}
