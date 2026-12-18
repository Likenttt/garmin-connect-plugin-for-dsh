import { parentPort, workerData } from 'node:worker_threads'
import { Decoder, Stream } from '@garmin/fitsdk'
import { NoLapRecordsError, summarizeLaps, type FitWorkerResult } from './activity-splits'
import { PublicToolError } from './utils/errors'

function decode(): FitWorkerResult {
  try {
    const decoder = new Decoder(Stream.fromBuffer(workerData.bytes))
    const { messages, errors } = decoder.read({ mergeHeartRates: false })
    if (errors.length) throw new Error('Incomplete FIT decode')
    return { report: summarizeLaps(messages.lapMesgs ?? [], workerData.ranges) }
  } catch (error) {
    if (error instanceof NoLapRecordsError) return { noLaps: true }
    return { error: error instanceof PublicToolError ? error.message : 'Could not decode Garmin FIT lap data.' }
  }
}

parentPort!.postMessage(decode())
