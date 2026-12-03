export async function captureChromiumWebCodecs(
  track: MediaStreamTrack,
  audio: MediaStreamTrack | null,
  url: string,
  token: string,
  colorMatrix: 'bt709' | 'smpte170m'
) {
  // SAFETY: Chromium's optional window track processor is capability-checked below.
  const { MediaStreamTrackProcessor } = globalThis as typeof globalThis & {
    MediaStreamTrackProcessor?: new <
      T extends VideoFrame | AudioData
    >(options: {
      track: MediaStreamTrack
      maxBufferSize: number
    }) => { readable: ReadableStream<T> }
  }

  if (!MediaStreamTrackProcessor || !globalThis.VideoEncoder) {
    throw new Error(
      'Browser video requires the window track processor and VideoEncoder.'
    )
  }

  const { width, height } = track.getSettings()

  if (!width || !height) {
    throw new Error('Exact-tab capture did not report its dimensions.')
  }

  // EXTERNAL: H.264 level 4.2 covers 1080p60; larger captures need the macroblock
  // throughput of level 5.1 or 5.2 (up to the protocol's 3840×2160 limit).
  const macroblocks = Math.ceil(width / 16) * Math.ceil(height / 16)

  const config: VideoEncoderConfig = {
    codec:
      macroblocks <= 8704
        ? 'avc1.42002a'
        : macroblocks * 60 <= 983040
          ? 'avc1.420033'
          : 'avc1.420034',
    width,
    height,
    bitrate: Math.round(
      Math.min(40_000_000, Math.max(8_000_000, width * height * 120 * 0.1))
    ),
    framerate: 120,
    latencyMode: 'realtime',
    bitrateMode: 'variable',
    // EXTERNAL: Chromium's software H.264 encoder otherwise treats pages as camera
    // video: it overshoots the bitrate on scrolling text and inserts keyframes.
    // Screen-content mode finds scrolled blocks instead of coding them again.
    contentHint: 'text',
    hardwareAcceleration: 'prefer-hardware',
    avc: { format: 'annexb' }
  }

  const hardwareSupported =
    (await VideoEncoder.isConfigSupported(config)).supported === true

  if (!hardwareSupported) {
    config.hardwareAcceleration = 'no-preference'
  }

  if (!(await VideoEncoder.isConfigSupported(config)).supported) {
    throw new Error(
      `Chromium cannot encode realtime ${width}×${height} AVC Annex-B, even with software fallback.`
    )
  }

  const MIN_WINDOW = 2
  const MAX_WINDOW = 32
  const ROUND_TRIP_PERIOD_MS = 5_000
  const MAX_SOCKET_BUFFER = 1024 * 1024
  const socket = new WebSocket(url)

  const reader = new MediaStreamTrackProcessor<VideoFrame>({
    track,
    maxBufferSize: 1
  }).readable.getReader()

  // EXTERNAL: AudioEncoder is optional in Chromium builds without Opus; video
  // keeps streaming silently when it is missing.
  const audioReader =
    audio && globalThis.AudioEncoder
      ? new MediaStreamTrackProcessor<AudioData>({
          track: audio,
          maxBufferSize: 16
        }).readable.getReader()
      : null

  let encoder: VideoEncoder | null = null
  let audioEncoder: AudioEncoder | null = null
  let stopped = false
  let latest: VideoFrame | null = null
  let latestEncoded = false
  let epoch = 0
  let sequence = 0
  let encoding = 0
  let acknowledged = 0
  let acknowledgedAt = 0
  let window = 4
  let sent: { sequence: number; at: number; limited: boolean }[] = []
  let shortestRoundTrip = Infinity
  let previousShortestRoundTrip = Infinity
  let shortestSince = 0
  let forceKey = false
  let refinements = 0
  let announced = false
  let started = performance.now()
  let captured = 0
  let dropped = 0
  let retry: ReturnType<typeof setTimeout> | null = null
  let idle: ReturnType<typeof setTimeout> | null = null

  const reset = () => {
    epoch = 0
    sequence = 0
    encoding = 0
    acknowledged = 0
    sent = []
    window = 4
    shortestRoundTrip = Infinity
    previousShortestRoundTrip = Infinity
    announced = false

    for (const timer of [retry, idle]) {
      if (timer) {
        clearTimeout(timer)
      }
    }

    retry = null
    idle = null

    if (encoder?.state !== 'closed') {
      encoder?.close()
    }

    encoder = null
  }

  const stop = () => {
    if (stopped) {
      return
    }

    stopped = true
    clearInterval(watchdog)
    reset()
    latest?.close()
    latest = null
    void reader.cancel().catch(() => undefined)
    void audioReader?.cancel().catch(() => undefined)

    if (audioEncoder?.state !== 'closed') {
      audioEncoder?.close()
    }

    track.stop()
    audio?.stop()
    socket.close()
  }

  const fail = (message: string) => {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(
        JSON.stringify({ type: 'error', message: message.slice(0, 512) })
      )
    }

    stop()
  }

  const encode = () => {
    if (
      stopped ||
      !epoch ||
      !encoder ||
      !latest ||
      latestEncoded ||
      encoding > 0 ||
      sequence - acknowledged >= window
    ) {
      return
    }

    if (socket.bufferedAmount > MAX_SOCKET_BUFFER) {
      retry ??= setTimeout(() => {
        retry = null
        encode()
      }, 4)

      return
    }

    if (latest.displayWidth !== width || latest.displayHeight !== height) {
      fail('Capture dimensions changed without restarting the video epoch.')

      return
    }

    const keyFrame = forceKey || sequence === 0
    forceKey = false
    latestEncoded = true
    encoding++
    encoder.encode(latest, { keyFrame })

    if (idle) {
      clearTimeout(idle)
    }

    // EXTERNAL: Realtime rate control spends few bits on fast motion. Once the page is
    // still, re-encode the same pixels so static text converges to full detail.
    idle = setTimeout(
      () => {
        idle = null

        if (latest && refinements < 2) {
          refinements++

          const copy = new VideoFrame(latest, {
            timestamp: latest.timestamp + refinements
          })

          latest.close()
          latest = copy
          latestEncoded = false
          encode()
        }
      },
      150 * (refinements + 1)
    )
  }

  const watchdog = setInterval(() => {
    if (
      epoch &&
      sequence > acknowledged &&
      performance.now() - acknowledgedAt > 3_000
    ) {
      acknowledged = sequence
      sent = []
      acknowledgedAt = performance.now()
      forceKey = true
      latestEncoded = false
      encode()
    }
  }, 1_000)

  track.addEventListener('ended', () => {
    if (!stopped) {
      fail('Exact-tab capture ended.')
    }
  })
  socket.onopen = () => socket.send(JSON.stringify({ token }))
  socket.onclose = stop
  socket.onerror = () => fail('Capture media socket failed.')
  socket.onmessage = ({ data }) => {
    const command = JSON.parse(data)

    if (command.type === 'stop') {
      reset()

      return
    }

    if (command.type === 'ack') {
      if (epoch && command.epoch === epoch) {
        acknowledged = Math.max(
          acknowledged,
          Math.min(command.sequence, sequence)
        )
        acknowledgedAt = performance.now()
        const answered = sent.find((item) => item.sequence === command.sequence)
        sent = sent.filter((item) => item.sequence > command.sequence)

        if (answered) {
          const roundTrip = Math.max(1, acknowledgedAt - answered.at)

          if (acknowledgedAt - shortestSince > ROUND_TRIP_PERIOD_MS) {
            previousShortestRoundTrip = shortestRoundTrip
            shortestRoundTrip = Infinity
            shortestSince = acknowledgedAt
          }

          shortestRoundTrip = Math.min(shortestRoundTrip, roundTrip)
          const base = Math.min(shortestRoundTrip, previousShortestRoundTrip)
          // EXTERNAL: Decoders and browser timers add a few milliseconds of jitter.
          const delay = Math.max(0, roundTrip - base - 8)
          const queued = (window * delay) / roundTrip

          if (queued > 2) {
            window = Math.max(MIN_WINDOW, window - 1 / window)
          } else if (queued < 1 && answered.limited) {
            window = Math.min(MAX_WINDOW, window + 1 / window)
          }
        }

        encode()
      }

      return
    }

    if (command.type === 'keyframe') {
      if (epoch && command.epoch === epoch) {
        acknowledged = sequence
        sent = []
        acknowledgedAt = performance.now()
        forceKey = true
        latestEncoded = false
        encode()
      }

      return
    }

    if (command.type !== 'start') {
      return
    }

    reset()
    epoch = command.epoch
    const generation = epoch
    captured = 0
    dropped = 0
    started = performance.now()
    acknowledgedAt = started
    forceKey = true
    encoder = new VideoEncoder({
      output: (chunk, metadata) => {
        if (stopped || epoch !== generation) {
          return
        }

        encoding--

        if (chunk.byteLength > 4 * 1024 * 1024 - 17) {
          fail('Encoded packet exceeded the media lane limit.')

          return
        }

        if (!announced) {
          if (
            chunk.type !== 'key' ||
            !metadata?.decoderConfig ||
            metadata.decoderConfig.description
          ) {
            fail('Expected an initial Annex-B keyframe with decoder metadata.')

            return
          }

          announced = true
          socket.send(
            JSON.stringify({
              type: 'webcodecsReady',
              epoch,
              codec: metadata.decoderConfig.codec,
              width,
              height,
              hardwareSupported,
              encoderPreference: config.hardwareAcceleration,
              processor: 'window',
              encoderBackend: 'unknown'
            })
          )
        }

        const packet = new Uint8Array(17 + chunk.byteLength)
        const header = new DataView(packet.buffer)
        header.setUint32(0, epoch)
        header.setUint32(4, ++sequence)
        header.setFloat64(8, chunk.timestamp)
        header.setUint8(16, chunk.type === 'key' ? 1 : 0)
        chunk.copyTo(packet.subarray(17))
        socket.send(packet)
        sent.push({
          sequence,
          at: performance.now(),
          limited: sequence - acknowledged + 1 >= window
        })
        encode()
      },
      error: (error) => fail(error.message)
    })
    encoder.configure(config)
    // EXTERNAL: Static tabs may emit no new frame on a control handoff.
    latestEncoded = false
    encode()
  }

  // EXTERNAL: Encoders signal the input frame's colour space, so mislabelled
  // capture frames are re-tagged with the matrix their pixels actually use.
  const relabel = async (frame: VideoFrame): Promise<VideoFrame> => {
    if (colorMatrix === 'bt709' || !frame.format || !frame.visibleRect) {
      return frame
    }

    const buffer = new Uint8Array(frame.allocationSize())
    const layout = await frame.copyTo(buffer)
    const { x, y, width, height } = frame.visibleRect

    const relabelled = new VideoFrame(buffer, {
      format: frame.format,
      codedWidth: frame.codedWidth,
      codedHeight: frame.codedHeight,
      timestamp: frame.timestamp,
      layout,
      visibleRect: { x, y, width, height },
      displayWidth: frame.displayWidth,
      displayHeight: frame.displayHeight,
      colorSpace: { ...frame.colorSpace.toJSON(), matrix: colorMatrix }
    })

    frame.close()

    return relabelled
  }

  const pump = async () => {
    while (!stopped) {
      const { value: raw, done } = await reader.read()

      if (done) {
        if (!stopped) {
          fail('Exact-tab capture ended.')
        }

        return
      }

      if (stopped) {
        raw.close()

        return
      }

      const frame = await relabel(raw)
      captured++

      if (latest && !latestEncoded) {
        dropped++
      }

      latest?.close()
      latest = frame
      latestEncoded = false
      refinements = 0
      encode()
    }
  }

  const pumpAudio = async (
    audioReader: ReadableStreamDefaultReader<AudioData>
  ) => {
    while (!stopped) {
      const { value: data, done } = await audioReader.read()

      if (done) {
        return
      }

      if (stopped || !epoch || socket.readyState !== WebSocket.OPEN) {
        data.close()
        continue
      }

      if (!audioEncoder) {
        const { sampleRate, numberOfChannels } = data

        const instance = new AudioEncoder({
          output: (chunk) => {
            if (stopped || !epoch || socket.readyState !== WebSocket.OPEN) {
              return
            }

            const packet = new Uint8Array(18 + chunk.byteLength)
            const header = new DataView(packet.buffer)
            header.setUint32(0, epoch)
            header.setUint32(4, sampleRate)
            header.setFloat64(8, chunk.timestamp)
            header.setUint8(16, 2)
            header.setUint8(17, numberOfChannels)
            chunk.copyTo(packet.subarray(18))
            socket.send(packet)
          },
          error: () => {
            void audioReader.cancel().catch(() => undefined)
          }
        })

        instance.configure({
          codec: 'opus',
          sampleRate,
          numberOfChannels,
          bitrate: 128_000
        })
        audioEncoder = instance
      }

      if (
        audioEncoder.state === 'configured' &&
        audioEncoder.encodeQueueSize < 8
      ) {
        audioEncoder.encode(data)
      }

      data.close()
    }
  }

  void pump().catch((error) => fail(String(error)))

  if (audioReader) {
    void pumpAudio(audioReader).catch(() => undefined)
  }

  return {
    stop,
    stats: () => ({
      epoch,
      sequence,
      captured,
      droppedRaw: dropped,
      inFlight: sequence - acknowledged,
      window,
      encodeQueueSize: encoder?.encodeQueueSize ?? 0,
      socketBufferedAmount: socket.bufferedAmount,
      retainedRawFrames: latest ? 1 : 0,
      captureSettings: track.getSettings(),
      hardwareSupported,
      encoderPreference: config.hardwareAcceleration,
      encoderBackend: 'unknown',
      elapsedMs: performance.now() - started
    })
  }
}
