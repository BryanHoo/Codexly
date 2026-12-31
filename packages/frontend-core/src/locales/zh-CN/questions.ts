export const questions = {
  questionnaire: {
    previous: "上一题",
    next: "下一题",
    progress: "第 {{current}} / {{total}} 题",
  },
  asyncQuestions: {
    deliveryPending: "答案已提交，投递结果尚未确认。请查看任务进展，勿重复发送。",
    pending: "待回答问题",
    pendingCount: "待回答 · {{count}} 组",
    previous: "上一组问题",
    next: "下一组问题",
    collapse: "收起问题",
    expand: "展开问题",
    close: "关闭问题",
    other: "其他回答",
    answer: "回答：{{question}}",
    send: "发送回答",
    sent: "已发送",
  },
} as const;
