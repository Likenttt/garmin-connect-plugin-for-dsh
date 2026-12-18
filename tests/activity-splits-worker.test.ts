import { EventEmitter } from 'node:events'
import { Worker } from 'node:worker_threads'
import { decodeActivitySplits, NoLapRecordsError, summarizeLaps } from '../src/activity-splits'
import { PublicToolError } from '../src/utils/errors'

jest.mock('node:worker_threads', () => ({ Worker: jest.fn() }))

function startDecode() {
  const worker = Object.assign(new EventEmitter(), { terminate: jest.fn().mockResolvedValue(1) })
  jest.mocked(Worker).mockReturnValueOnce(worker as unknown as Worker)
  const bytes = Buffer.from('test FIT')
  const ranges = [{ fromLap: 1, toLap: 1 }]
  const result = decodeActivitySplits(bytes, ranges)
  return { worker, result, bytes, ranges }
}

beforeEach(() => { jest.useFakeTimers() })
afterEach(() => {
  jest.useRealTimers()
  jest.clearAllMocks()
})

it('passes the FIT and ranges to a bounded worker and cancels its timeout on normal exit', async () => {
  const { worker, result, bytes, ranges } = startDecode()
  expect(Worker).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
    workerData: { bytes, ranges },
    resourceLimits: { maxOldGenerationSizeMb: 256 },
  }))
  const report = summarizeLaps([{ totalDistance: 1000, totalTimerTime: 270 }], ranges)
  worker.emit('message', { report })
  worker.emit('exit', 0)
  await expect(result).resolves.toEqual(report)
  expect(jest.getTimerCount()).toBe(0)
  expect(worker.terminate).not.toHaveBeenCalled()
})

it('terminates a stuck worker exactly once after 20 seconds and ignores a late reply', async () => {
  const { worker, result } = startDecode()
  jest.advanceTimersByTime(19_999)
  expect(worker.terminate).not.toHaveBeenCalled()
  jest.advanceTimersByTime(1)
  expect(worker.terminate).toHaveBeenCalledTimes(1)
  worker.emit('message', { noLaps: true })
  worker.emit('exit', 1)
  await expect(result).rejects.toThrow('Could not decode Garmin FIT lap data.')
  expect(jest.getTimerCount()).toBe(0)
})

it.each([0, 1])('rejects exit code %i without a reply and releases the timer', async code => {
  const { worker, result } = startDecode()
  worker.emit('exit', code)
  await expect(result).rejects.toBeInstanceOf(PublicToolError)
  expect(jest.getTimerCount()).toBe(0)
  expect(worker.terminate).not.toHaveBeenCalled()
})

it('hides private errors from a crashed worker', async () => {
  const { worker, result } = startDecode()
  worker.emit('error', new Error('cannot open /private/account/watch.fit'))
  worker.emit('exit', 1)
  await expect(result).rejects.toMatchObject({
    name: 'PublicToolError', message: 'Could not decode Garmin FIT lap data.',
  })
  expect(jest.getTimerCount()).toBe(0)
})

it('keeps missing laps distinct from a public range error', async () => {
  const empty = startDecode()
  const invalid = startDecode()
  const message = 'Requested range exceeds the recorded lap count: 1'
  invalid.worker.emit('message', { error: message })
  empty.worker.emit('message', { noLaps: true })
  invalid.worker.emit('exit', 0)
  empty.worker.emit('exit', 0)
  await expect(empty.result).rejects.toBeInstanceOf(NoLapRecordsError)
  await expect(invalid.result).rejects.toThrow(message)
  expect(jest.getTimerCount()).toBe(0)
})
