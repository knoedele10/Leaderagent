import type { ReviewQueueItem, WhisperItem } from '@leader/shared'

/** 领导复盘与轻问中心（/review）占位：待确认列表、纠正写回与轻问卡片箱。 */
export interface ReviewCenterState {
  queue: ReviewQueueItem[]
  whispers: WhisperItem[]
}
