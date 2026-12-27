/**
 * S4 production helpers: progress accounting, the endgame trigger and a
 * small persistent marker block inside the S3 continuation state.
 *
 * S4 is a production run of the S3 engine, not a new engine. These helpers do
 * not call a model, change the frozen provider/model, touch sealed drafts or
 * relax the private-work export guard.
 */
export const S4_TARGET_MIN_CHARS = 200000
export const S4_TARGET_MAX_CHARS = 300000
export const S4_MIN_PLANNED_CHAPTER_CHARS = 1800

export const S4_PHASE = Object.freeze({
  PRODUCTION: 'production',
  FINAL_ARC: 'final-arc',
  ENDING_WRITTEN: 'ending-written',
  FINAL_REVIEWED: 'final-reviewed',
  ACCEPTED: 'accepted',
})

function positiveInt(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback
}

export function ensureS4State(state, options = {}) {
  if (!state || typeof state !== 'object') return null
  if (!state.s4 || typeof state.s4 !== 'object' || Array.isArray(state.s4)) {
    state.s4 = {
      schemaVersion: 1,
      targetMinChars: positiveInt(options.s4TargetMinChars, S4_TARGET_MIN_CHARS),
      targetMaxChars: positiveInt(options.s4TargetMaxChars, S4_TARGET_MAX_CHARS),
      phase: S4_PHASE.PRODUCTION,
      finalArcId: null,
      finalArcStartedAt: null,
      endingChapter: null,
      endingApprovedAt: null,
      finalReviewRounds: [],
      finalReview: null,
      acceptance: null,
    }
  }
  const s4 = state.s4
  s4.targetMinChars = positiveInt(s4.targetMinChars, S4_TARGET_MIN_CHARS)
  s4.targetMaxChars = positiveInt(s4.targetMaxChars, S4_TARGET_MAX_CHARS)
  s4.phase = typeof s4.phase === 'string' ? s4.phase : S4_PHASE.PRODUCTION
  if (!Array.isArray(s4.finalReviewRounds)) s4.finalReviewRounds = []
  if (!('finalArcId' in s4)) s4.finalArcId = null
  if (!('endingChapter' in s4)) s4.endingChapter = null
  return s4
}

export function activeAttemptOf(chapter) {
  return chapter?.attempts?.find(item => item.id === chapter.activeAttemptId) ?? null
}

export function activeChapterCharCount(chapter) {
  const attempt = activeAttemptOf(chapter)
  if (!attempt) return 0
  if (Number.isInteger(attempt.charCount)) return attempt.charCount
  const last = Array.isArray(attempt.versions) ? attempt.versions.at(-1) : null
  return Number.isInteger(last?.charCount) ? last.charCount : 0
}

/**
 * Added characters are the active, accepted-into-state continuation chapters
 * (ch_473 onward). The original source book and sealed old drafts are not in
 * `state.chapters`, so they can never be counted here.
 */
export function addedCharCount(state) {
  return (state?.chapters ?? []).reduce((sum, chapter) => sum + activeChapterCharCount(chapter), 0)
}

export function completedChapterCount(state) {
  return (state?.chapters ?? []).filter(chapter => {
    const attempt = activeAttemptOf(chapter)
    return attempt?.stage === 'complete' && typeof attempt.textFile === 'string'
  }).length
}

/**
 * Decide before planning a new arc whether this arc must be the final one.
 * Trigger when the conservative minimum output of one more arc (1800 chars *
 * arc length) is enough to reach the 200k lower bound. This leaves headroom
 * below the 300k upper bound for the 1800–3200-char chapters the writer emits.
 */
export function shouldPlanFinalArc(state) {
  const s4 = state?.s4
  if (!s4 || s4.phase !== S4_PHASE.PRODUCTION || s4.finalArcId) return false
  const arcLength = positiveInt(state.plan?.arcLength, 20)
  const trigger = Math.max(1, s4.targetMinChars - arcLength * S4_MIN_PLANNED_CHAPTER_CHARS)
  return addedCharCount(state) >= trigger
}

/**
 * Keep the final arc inside the 200k–300k window using the observed average
 * chapter length. At the trigger point there is normally room for the full
 * arc length; this only shortens the finale when earlier chapters were long.
 * It always plans at least one chapter and never more than the normal arc.
 */
export function finalArcChapterCount(state) {
  const s4 = state?.s4
  if (!s4) return positiveInt(state?.plan?.arcLength, 20)
  const arcLength = positiveInt(state.plan?.arcLength, 20)
  const added = addedCharCount(state)
  const completed = completedChapterCount(state)
  const average = completed > 0 ? Math.max(1, Math.round(added / completed)) : 2200
  const maxByBudget = Math.max(1, Math.floor((s4.targetMaxChars - added) / average))
  let length = Math.min(arcLength, maxByBudget)
  if (added < s4.targetMinChars) {
    const minNeeded = Math.ceil((s4.targetMinChars - added) / average)
    length = Math.min(Math.max(length, minNeeded), arcLength, maxByBudget)
  }
  return Math.max(1, length)
}

export function isFinaleChapter(arc, outlineNumber) {
  return Boolean(arc?.finale) && arc?.endChapter === outlineNumber
}

export function describeS4(state) {
  const s4 = state?.s4
  if (!s4) return null
  const addedChars = addedCharCount(state)
  return {
    phase: s4.phase,
    targetMinChars: s4.targetMinChars,
    targetMaxChars: s4.targetMaxChars,
    addedChars,
    chapterCount: completedChapterCount(state),
    remainingToMin: Math.max(0, s4.targetMinChars - addedChars),
    overMax: Math.max(0, addedChars - s4.targetMaxChars),
    meetsMinChars: addedChars >= s4.targetMinChars,
    withinMaxChars: addedChars <= s4.targetMaxChars,
    finalArcId: s4.finalArcId ?? null,
    endingChapter: s4.endingChapter ?? null,
    endingApprovedAt: s4.endingApprovedAt ?? null,
    finalReviewRounds: Array.isArray(s4.finalReviewRounds) ? s4.finalReviewRounds.length : 0,
    accepted: Boolean(s4.acceptance?.acceptedAt),
  }
}
