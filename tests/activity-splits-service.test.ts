import { GarminToolService, type ActivityArgs, type GarminDataClient } from '../src/tool-service'
import { GarminAccountChangedError, GarminAuthenticationRequiredError } from '../src/utils/errors'

const raw = Object.freeze({
  activityId: 42, activityName: 'Track', distance: 2000, lapCount: 5,
  splitSummaries: [{ distance: 2000 }],
  // Only a local FIT decode may supply this field, even if the upstream cache contains it.
  fitSplits: { status: 'ok', laps: [{ lap: 99 }] },
})

function setup(detail: 'compact' | 'full' = 'full') {
  const list = jest.fn<Promise<unknown[]>, [number, number]>().mockResolvedValue([raw])
  const download = jest.fn().mockRejectedValue(new Error('private URL for runner@example.test'))
  const service = new GarminToolService({
    getActivities: list,
    downloadOriginalActivityZip: download,
  } as unknown as GarminDataClient, {
    activityDetail: detail, fitDownloadDir: '', accountRegion: 'global', accountUsername: 'runner@example.test',
  })
  return { service, list, download }
}

describe('automatic FIT selection', () => {
  it.each<[string, ActivityArgs, number]>([
    ['default list', {}, 5],
    ['explicit full list with one item left', { detail: 'full', limit: 10 }, 10],
    ['compact override', { detail: 'compact', limit: 1 }, 1],
    ['limit clamped to one', { limit: 0 }, 1],
    ['limit truncated to one', { limit: 1.5 }, 1],
  ])('does not load or accept laps for a %s', async (_label, args, expectedLimit) => {
    const { service, download, list } = setup()
    const [row] = await service.getActivities(args)
    expect(list).toHaveBeenCalledWith(0, expectedLimit)
    expect(row).not.toHaveProperty('fitSplits')
    expect(download).not.toHaveBeenCalled()
  })

  it('never chooses an arbitrary item from an empty or unexpectedly long page', async () => {
    const { service, list, download } = setup()
    list.mockResolvedValueOnce([]).mockResolvedValueOnce([raw, { ...raw, activityId: 43 }])
    await expect(service.getActivities({ limit: 1 })).resolves.toEqual([])
    const rows = await service.getActivities({ limit: 1 })
    expect(rows.map(r => r.id)).toEqual([42, 43])
    expect(rows.every(r => !('fitSplits' in r))).toBe(true)
    expect(download).not.toHaveBeenCalled()
  })

  it('keeps compact as configured even for one activity', async () => {
    const { service, download } = setup('compact')
    const [row] = await service.getActivities({ limit: 1 })
    expect(row).not.toHaveProperty('fitSplits')
    expect(row).not.toHaveProperty('splitSummaries')
    expect(download).not.toHaveBeenCalled()
  })

  it('selects only the requested row and never mutates a cached summary after a failed download', async () => {
    const { service, list, download } = setup()
    const [row] = await service.getActivities({ limit: 1, offset: 7 })
    expect(list).toHaveBeenCalledWith(7, 1)
    expect(download).toHaveBeenCalledWith(42, expect.any(String))
    expect(row).toMatchObject({ id: 42, lapCount: 5, splitSummaries: raw.splitSummaries })
    expect(row.fitSplits).toEqual({ status: 'failed', message: expect.any(String) })
    expect(JSON.stringify(row)).not.toMatch(/private URL|runner@example|99/)
    const [again] = await service.getActivities({ limit: 5 })
    expect(again).not.toHaveProperty('fitSplits')
    expect(raw.fitSplits.laps).toEqual([{ lap: 99 }])
    expect(download).toHaveBeenCalledTimes(1)
  })

  it('rejects IDs that only become positive integers through coercion or loss of precision', async () => {
    const { service, list, download } = setup()
    for (const activityId of [undefined, null, true, 0, -1, 2.5, '1e2', '0x10', ' 42', '9007199254740993']) {
      list.mockResolvedValueOnce([{ ...raw, activityId }])
      const [row] = await service.getActivities({ limit: 1 })
      expect(row.fitSplits).toEqual({ status: 'failed', message: expect.stringContaining('ID') })
    }
    expect(download).not.toHaveBeenCalled()
  })

  it('keeps list failures distinct from an unavailable FIT', async () => {
    const { service, list, download } = setup()
    const error = new Error('list unavailable')
    list.mockRejectedValueOnce(error)
    await expect(service.getActivities({ limit: 1 })).rejects.toBe(error)
    expect(download).not.toHaveBeenCalled()
  })

  it.each([new GarminAccountChangedError(), new GarminAuthenticationRequiredError('expired')])(
    'propagates %p from the FIT request rather than returning a stale activity',
    async error => {
      const { service, download } = setup()
      download.mockRejectedValueOnce(error)
      await expect(service.getActivities({ limit: 1 })).rejects.toBe(error)
      expect(download).toHaveBeenCalledTimes(1)
    },
  )
})
