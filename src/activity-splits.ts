import type { LapMesg } from '@garmin/fitsdk'
import { Worker } from 'node:worker_threads'
import { PublicToolError } from './utils/errors'

export interface SplitArgs {
  activityId: number
  ranges?: Array<{ fromLap: number; toLap: number }>
}

const RANGE_GUIDANCE =
  'For exact interval times use the returned blocks or request ranges from get_garmin_activity_splits. ' +
  'Check distanceMeters and timerSeconds. Never substitute fastest splits for opening splits.'

export const ACTIVITIES_DESCRIPTION =
  'List recent Garmin activities. For a single activity review, including races and intervals, check FIT laps even when splitSummaries exist. ' +
  'For the latest activity use limit=1 with detail="full" to include fitSplits automatically. Use fitSplits.laps on success. ' +
  'Compact and list queries skip FIT. For a review from a list call get_garmin_activity_splits with only the selected id on the same account. ' +
  'If fitSplits.status is no_laps or failed, report the limitation without guessing splits or repeating the request. ' + RANGE_GUIDANCE

export const SPLIT_DESCRIPTION =
  'Read one activity’s FIT laps locally for pacing, race or interval analysis. ' +
  'Use the selected activityId from get_garmin_activities. Reuse fitSplits when present unless you need custom ranges. ' +
  'Includes timer pace, heart rate, power, elevation, complete 5 km blocks and optional inclusive lap ranges. ' +
  'Lap numbers are not necessarily kilometres. No route or permanent export. ' + RANGE_GUIDANCE

export class NoLapRecordsError extends PublicToolError {
  constructor() { super('Garmin FIT contains no lap records.') }
}

export function validateSplitArgs({ activityId, ranges = [] }: SplitArgs): void {
  if (!Number.isSafeInteger(activityId) || activityId <= 0) {
    throw new PublicToolError('Invalid activityId: expected a positive integer')
  }
  if (!Array.isArray(ranges) || ranges.length > 20 || ranges.some(range =>
    !Number.isSafeInteger(range?.fromLap) || !Number.isSafeInteger(range?.toLap)
    || range.fromLap < 1 || range.toLap < range.fromLap)) {
    throw new PublicToolError('Provide at most 20 inclusive, one-based lap ranges with fromLap <= toLap.')
  }
}

function metric(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function rounded(value: number): number {
  return Math.round(value * 1000) / 1000
}

function timed(distanceMeters: number | null, timerSeconds: number | null) {
  const pace = distanceMeters && timerSeconds ? timerSeconds * 1000 / distanceMeters : null
  const seconds = pace === null ? null : Math.round(pace)
  return {
    distanceMeters, timerSeconds,
    paceSecondsPerKm: pace === null ? null : rounded(pace),
    pacePerKm: seconds === null ? null
      : Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0'),
  }
}

export function summarizeLaps(messages: LapMesg[], ranges: SplitArgs['ranges'] = []) {
  if (!messages.length) throw new NoLapRecordsError()
  if (ranges.some(r => r.toLap > messages.length)) {
    throw new PublicToolError('Requested range exceeds the recorded lap count: ' + messages.length)
  }

  // Whitelist numeric fields. Never pass through raw messages, positions or developer data.
  const laps = messages.map((lap, index) => ({
    lap: index + 1,
    ...timed(metric(lap.totalDistance), metric(lap.totalTimerTime)),
    elapsedSeconds: metric(lap.totalElapsedTime),
    averageHeartRate: metric(lap.avgHeartRate),
    averagePowerWatts: metric(lap.avgPower),
    ascentMeters: metric(lap.totalAscent),
    descentMeters: metric(lap.totalDescent),
  }))

  function aggregate({ fromLap, toLap }: { fromLap: number; toLap: number }) {
    const selected = laps.slice(fromLap - 1, toLap)
    function sum(key: 'distanceMeters' | 'timerSeconds' | 'ascentMeters' | 'descentMeters') {
      let total = 0
      for (const lap of selected) {
        const value = lap[key]
        if (value === null) return null
        total += value
      }
      return rounded(total)
    }
    return {
      fromLap, toLap, ...timed(sum('distanceMeters'), sum('timerSeconds')),
      ascentMeters: sum('ascentMeters'), descentMeters: sum('descentMeters'),
    }
  }

  // Keep completed blocks even if the watch records several short laps at the finish.
  // After the first irregular lap the lap number can no longer identify a kilometre.
  const irregular = laps.findIndex(lap => lap.distanceMeters !== 1000)
  const fullKm = irregular === -1 ? laps.length : irregular
  const last = laps[laps.length - 1].distanceMeters
  const kilometerAligned = fullKm > 0 && (fullKm === laps.length
    || (fullKm === laps.length - 1 && last !== null && last > 0 && last < 1000))
  const fiveKmBlocks = []
  for (let end = 5; end <= fullKm; end += 5) {
    fiveKmBlocks.push(aggregate({ fromLap: end - 4, toLap: end }))
  }
  return {
    source: 'fit', lapCount: laps.length, kilometerAligned,
    completeKilometers: kilometerAligned ? fullKm : null,
    total: aggregate({ fromLap: 1, toLap: laps.length }),
    fiveKmBlocks, ranges: ranges.map(aggregate), laps,
  }
}

export type SplitReport = ReturnType<typeof summarizeLaps>
export type ActivityFitSplits =
  | ({ status: 'ok'; activityId: number } & SplitReport)
  | { status: 'no_laps' | 'failed'; message: string }

export type FitWorkerResult = { report: SplitReport } | { noLaps: true } | { error: string }

// Keep the SDK's synchronous decode and record allocations off the shared host thread.
export async function decodeActivitySplits(bytes: Buffer, ranges: SplitArgs['ranges']): Promise<SplitReport> {
  const worker = new Worker(require.resolve('./fit-worker'), {
    workerData: { bytes, ranges },
    resourceLimits: { maxOldGenerationSizeMb: 256 },
  })
  return new Promise<SplitReport>((resolve, reject) => {
    const fail = () => reject(new PublicToolError('Could not decode Garmin FIT lap data.'))
    const timeout = setTimeout(() => { fail(); void worker.terminate() }, 20_000)
    let received = false
    worker.once('message', (result: FitWorkerResult) => {
      received = true
      if ('noLaps' in result) reject(new NoLapRecordsError())
      else if ('error' in result) reject(new PublicToolError(result.error))
      else resolve(result.report)
    })
    worker.once('error', fail)
    worker.once('exit', () => {
      clearTimeout(timeout)
      if (!received) fail()
    })
  })
}
