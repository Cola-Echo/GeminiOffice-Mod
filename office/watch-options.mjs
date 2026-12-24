export const DEFAULT_WATCH_MS=30*60*1000;
// A single Windows/Node timer can represent a signed 32-bit millisecond delay.
export const MAX_WATCH_MS=0x7fffffff;
export const watchTimeout={
  type:'integer',minimum:1000,maximum:MAX_WATCH_MS,
  description:'后台最长等待毫秒数，默认 30 分钟。跨夜任务可指定实际时长，重启后沿用原截止时间。'
};
export const settleOptions={
  require_change:{type:'boolean',description:'true 等待一次实际变化，false 在已静止时直接核对。省略时给非空的现有内容留出观察期。'},
  no_change_grace_ms:{type:'integer',minimum:500,maximum:300000,description:'允许将已有非空内容判定为稳定之前的观察毫秒数。'}
};
