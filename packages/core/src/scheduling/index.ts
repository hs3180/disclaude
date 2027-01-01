/**
 * Scheduling module - Core scheduling utilities.
 *
 * This module provides:
 * - CooldownManager: Manages cooldown periods for scheduled tasks
 * - BotChatMappingStore: Context-to-chatId mapping for bot groups (Issue #2947)
 * - ScheduledTask: Type definition for scheduled tasks
 * - ScheduleFileScanner: Scans and parses schedule markdown files
 * - ScheduleFileWatcher: Hot reload for schedule files
 * - ScheduleManager: Query operations for scheduled tasks
 * - Scheduler: Cron-based task execution (via InputMessageRouter)
 *
 * @module @disclaude/core/scheduling
 */

// Types
export { type ScheduledTask } from './scheduled-task.js';

// Cooldown
export {
  CooldownManager,
  type CooldownManagerOptions,
} from './cooldown-manager.js';

// Failure streaks (Issue #4648 residual ⑥: restart-surviving failure counts)
export {
  TaskFailureStore,
  type TaskFailureStoreOptions,
} from './task-failure-store.js';

// Fixed-text outbound lane (Issue #5777: at-most-once per occurrence)
export {
  FixedTextDeliveryStore,
  formatFixedTextOccurrence,
  type FixedTextDeliveryRecord,
  type FixedTextDeliveryState,
  type FixedTextDeliveryStoreOptions,
  type ReservationResult,
  type SettledDeliveryState,
} from './fixed-text-delivery-store.js';

// Bot Chat Mapping (Issue #2947: context-to-chatId mapping)
export {
  BotChatMappingStore,
  makeMappingKey,
  parseGroupNameToKey,
  purposeFromKey,
  type MappingPurpose,
  type MappingEntry,
  type MappingTable,
  type RebuildResult,
  type BotChatMappingStoreOptions,
} from './bot-chat-mapping.js';

// File Scanner & Watcher
export {
  ScheduleFileScanner,
  ScheduleFileWatcher,
  type ScheduleFileTask,
  type ScheduleDiagnostic,
  type OnScheduleDiagnostic,
  type ScheduleFileScannerOptions,
  type OnFileAdded,
  type OnFileChanged,
  type OnFileRemoved,
  type ScheduleFileWatcherOptions,
} from './schedule-watcher.js';

// Manager
export {
  ScheduleManager,
  type ScheduleManagerOptions
} from './schedule-manager.js';

// Scheduler
export {
  Scheduler,
  TaskTimeoutError,
  type SchedulerCallbacks,
  type SchedulerOptions,
} from './scheduler.js';

// Occurrence ledger (Issue #5763: restart-straddled occurrences, provable-missed vs unknown)
export {
  classifyOccurrence,
  enumerateOccurrences,
  occurrenceKey,
  reconcileStartup,
  MAX_ENUMERATED_OCCURRENCES,
  type EnumerateResult,
  type EnumeratedOccurrence,
  type LifecycleEvidence,
  type OccurrenceDelivery,
  type OccurrenceLookup,
  type OccurrenceRecord,
  type OccurrenceStatus,
  type ReconcileGap,
  type ReconcileInput,
  type ReconcileResult,
} from './schedule-occurrence.js';
export {
  OccurrenceStore,
  DEFAULT_OCCURRENCE_RETENTION_MS,
  DEFAULT_OCCURRENCES_PER_TASK,
  type OccurrenceStoreOptions,
  type LifecycleState,
} from './occurrence-store.js';
