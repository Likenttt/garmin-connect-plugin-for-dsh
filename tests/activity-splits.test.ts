import { NoLapRecordsError, summarizeLaps, validateSplitArgs } from '../src/activity-splits'

const km = (seconds: number) => ({ totalDistance: 1000, totalTimerTime: seconds })

it('uses timer totals for weighted pace, separates a partial finish and only emits metrics', () => {
  const result = summarizeLaps([
    { ...km(310), totalElapsedTime: 330, startPositionLat: 99, avgHeartRate: 159 },
    km(300), km(292.162), km(250), km(245), { totalDistance: 250, totalTimerTime: 55 },
  ], [{ fromLap: 1, toLap: 3 }, { fromLap: 5, toLap: 6 }])
  expect(result.laps[0]).toMatchObject({ pacePerKm: '5:10', averageHeartRate: 159, elapsedSeconds: 330 })
  expect(result.laps[0]).not.toHaveProperty('startPositionLat')
  expect(result.ranges[0]).toMatchObject({ timerSeconds: 902.162, pacePerKm: '5:01' })
  expect(result.ranges[1]).toMatchObject({ distanceMeters: 1250, pacePerKm: '4:00' })
  expect(result.completeKilometers).toBe(5)
  expect(result.fiveKmBlocks).toHaveLength(1)
  expect(result.fiveKmBlocks[0].distanceMeters).toBe(5000)
})

it('keeps manual laps, zero-distance recoveries and missing metrics distinct', () => {
  const result = summarizeLaps([
    { totalDistance: 800, totalTimerTime: 200 }, { totalDistance: 0, totalTimerTime: 90 },
    { totalTimerTime: 211 },
  ])
  expect(result.kilometerAligned).toBe(false)
  expect(result.fiveKmBlocks).toEqual([])
  expect(result.laps[1]).toMatchObject({ timerSeconds: 90, pacePerKm: null, distanceMeters: 0 })
  expect(result.total).toMatchObject({ pacePerKm: null, distanceMeters: null, timerSeconds: 501, ascentMeters: null })
})

it('weights uneven intervals by distance and counts timed rests but excludes paused time', () => {
  const result = summarizeLaps([
    { totalDistance: 400, totalTimerTime: 96, totalElapsedTime: 126 },
    { totalDistance: 800, totalTimerTime: 240 },
    { totalDistance: 0, totalTimerTime: 30 },
  ], [{ fromLap: 2, toLap: 3 }, { fromLap: 1, toLap: 2 }])
  expect(result.total).toMatchObject({ distanceMeters: 1200, timerSeconds: 366, pacePerKm: '5:05' })
  expect(result.ranges).toMatchObject([
    { fromLap: 2, toLap: 3, paceSecondsPerKm: 337.5, pacePerKm: '5:38' },
    { fromLap: 1, toLap: 2, paceSecondsPerKm: 280, pacePerKm: '4:40' },
  ])
})

it('isolates invalid sensor readings to the affected fields and ranges', () => {
  const result = summarizeLaps([
    { ...km(240), totalAscent: 12, totalDescent: 1 },
    { ...km(0), totalAscent: -1, totalDescent: 0, avgPower: NaN, avgHeartRate: Infinity },
    { totalDistance: NaN, totalTimerTime: -5, totalDescent: 7 },
  ], [{ fromLap: 1, toLap: 1 }])
  expect(result.laps[1]).toMatchObject({
    timerSeconds: 0, pacePerKm: null, averagePowerWatts: null, averageHeartRate: null, ascentMeters: null,
  })
  expect(result.total).toMatchObject({
    distanceMeters: null, timerSeconds: null, paceSecondsPerKm: null, ascentMeters: null, descentMeters: 8,
  })
  expect(result.ranges[0]).toMatchObject({ pacePerKm: '4:00', ascentMeters: 12, descentMeters: 1 })
})

it('only emits a 5 km block when the fifth lap is a full kilometre', () => {
  const firstFour = [km(240), km(240), km(240), km(240)]
  const finish = { totalDistance: 999.99, totalTimerTime: 240 }
  expect(summarizeLaps([finish])).toMatchObject({ kilometerAligned: false, completeKilometers: null })
  expect(summarizeLaps([...firstFour, finish])).toMatchObject({
    completeKilometers: 4, fiveKmBlocks: [], total: { distanceMeters: 4999.99 },
  })
  const exact = summarizeLaps([...firstFour, km(240)])
  expect(exact.completeKilometers).toBe(5)
  expect(exact.fiveKmBlocks).toEqual([exact.total])
})

it('accepts at most 20 inclusive ranges and requires positive safe integers', () => {
  const ranges = Array.from({ length: 20 }, (_, i) => ({ fromLap: i + 1, toLap: i + 1 }))
  expect(() => validateSplitArgs({ activityId: Number.MAX_SAFE_INTEGER, ranges })).not.toThrow()
  expect(() => validateSplitArgs({ activityId: 1, ranges: [...ranges, ranges[0]] })).toThrow('ranges')
  for (const activityId of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => validateSplitArgs({ activityId })).toThrow('activityId')
  }
  for (const [fromLap, toLap] of [[0, 1], [2, 1], [1.5, 2], [1, Number.MAX_SAFE_INTEGER + 1]]) {
    expect(() => validateSplitArgs({ activityId: 1, ranges: [{ fromLap, toLap }] })).toThrow('ranges')
  }
})

it('distinguishes a FIT with no laps from a request exceeding the recorded laps', () => {
  expect(() => summarizeLaps([])).toThrow(NoLapRecordsError)
  expect(() => summarizeLaps([km(271)], [{ fromLap: 1, toLap: 1 }, { fromLap: 1, toLap: 2 }]))
    .toThrow('exceeds the recorded lap count: 1')
})

it('keeps the final 248 m out of whole-kilometre comparisons and includes them in the watch total', () => {
  // Synthetic opening laps reproduce the rounding and inclusive-range edge cases.
  const seconds = [
    310, 300, 292.162, 246.748, 244.181,
    255, 256, 261, 248, 257.065,
    254, 260, 259, 254, 245.415,
    250, 251, 256.083, 252.646, 259.036,
    244.779,
  ]
  const result = summarizeLaps([
    ...seconds.map(km), { totalDistance: 248.32, totalTimerTime: 59.202 },
  ], [{ fromLap: 1, toLap: 3 }, { fromLap: 4, toLap: 21 }, { fromLap: 20, toLap: 20 }])
  expect(result).toMatchObject({ lapCount: 22, completeKilometers: 21, kilometerAligned: true })
  expect(result.total).toMatchObject({ distanceMeters: 21248.32, timerSeconds: 5515.317, pacePerKm: '4:20' })
  expect(result.ranges.map(r => [r.timerSeconds, r.pacePerKm])).toEqual([
    [902.162, '5:01'], [4553.953, '4:13'], [259.036, '4:19'],
  ])
  expect(result.fiveKmBlocks.map(b => [b.fromLap, b.toLap, b.timerSeconds])).toEqual([
    [1, 5, 1393.091], [6, 10, 1277.065], [11, 15, 1272.415], [16, 20, 1268.765],
  ])
  expect(result.laps[20]).toMatchObject({ lap: 21, pacePerKm: '4:05', timerSeconds: 244.779 })
  expect(result.laps[21]).toMatchObject({ lap: 22, distanceMeters: 248.32, pacePerKm: '3:58' })
})

it('does not call five manual laps five kilometres even when their total is exactly 5000 m', () => {
  const result = summarizeLaps([
    km(299.5), { totalDistance: 750, totalTimerTime: 180 }, km(240),
    { totalDistance: 1250, totalTimerTime: 360 }, km(240),
  ])
  expect(result.laps[0].pacePerKm).toBe('5:00')
  expect(result).toMatchObject({ kilometerAligned: false, completeKilometers: null, fiveKmBlocks: [] })
})

it('keeps missing elevation distinct from flat terrain, and never substitutes elapsed for timer time', () => {
  const result = summarizeLaps([
    { ...km(240), totalAscent: 0, totalDescent: 0 },
    { totalDistance: 1000, totalElapsedTime: 300, totalAscent: 10 },
  ])
  expect(result.laps[0]).toMatchObject({ ascentMeters: 0, descentMeters: 0 })
  expect(result.laps[1]).toMatchObject({ timerSeconds: null, pacePerKm: null, elapsedSeconds: 300 })
  expect(result.total).toMatchObject({ ascentMeters: 10, descentMeters: null, pacePerKm: null })
})

it('keeps the opening blocks and exact ranges when a marathon ends with two short laps', () => {
  const result = summarizeLaps([
    ...Array.from({ length: 21 }, () => km(290.125)),
    ...Array.from({ length: 21 }, () => km(335.25)),
    { totalDistance: 195, totalTimerTime: 55 },
    { totalDistance: 350, totalTimerTime: 90 },
  ], [{ fromLap: 1, toLap: 21 }, { fromLap: 22, toLap: 44 }])
  expect(result).toMatchObject({ kilometerAligned: false, completeKilometers: null })
  expect(result.fiveKmBlocks).toHaveLength(8)
  expect(result.fiveKmBlocks[7]).toMatchObject({ fromLap: 36, toLap: 40, distanceMeters: 5000 })
  expect(result.ranges).toMatchObject([
    { distanceMeters: 21000, timerSeconds: 6092.625 },
    { distanceMeters: 21545, timerSeconds: 7185.25 },
  ])
  expect(result.total).toMatchObject({ distanceMeters: 42545, timerSeconds: 13277.875 })
})

it('never resumes kilometre blocks after an irregular lap changes the boundary', () => {
  const block = Array.from({ length: 5 }, () => km(300))
  const result = summarizeLaps([...block, { totalDistance: 300, totalTimerTime: 95 }, ...block])
  expect(result.fiveKmBlocks).toMatchObject([{ fromLap: 1, toLap: 5, distanceMeters: 5000 }])
  expect(result.kilometerAligned).toBe(false)
})
