import { useEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'

export type DrawPhase = 'idle' | 'spinning' | 'revealing'

const LETTERS = [
  { letter: 'B', from: 1, color: '#2563eb', shade: '#1e3a8a' },
  { letter: 'I', from: 19, color: '#dc2626', shade: '#7f1d1d' },
  { letter: 'N', from: 37, color: '#9333ea', shade: '#4c1d95' },
  { letter: 'G', from: 55, color: '#16a34a', shade: '#14532d' },
  { letter: 'O', from: 73, color: '#ea580c', shade: '#7c2d12' },
] as const

const MAX_NUMBER = 90
const SPIN_TICK_MS = 70
// Gaps between the last reel ticks, so the reel visibly slows down before landing.
const SETTLE_TICKS_MS = [80, 100, 130, 170, 220, 290, 380]
const BURST_DOTS = 14

export function bingoColumn(number: number) {
  const idx = Math.min(LETTERS.length - 1, Math.max(0, Math.floor((number - 1) / 18)))
  return LETTERS[idx]
}

function randomFrom(pool: number[], avoid?: number | null) {
  if (pool.length === 0) return 1
  if (pool.length === 1) return pool[0]
  let n = pool[Math.floor(Math.random() * pool.length)]
  if (n === avoid) n = pool[(pool.indexOf(n) + 1) % pool.length]
  return n
}

interface NumberDrawProps {
  phase: DrawPhase
  /** The number that was drawn. Set it when switching to `revealing`. */
  drawnNumber: number | null
  /** Numbers already on the board, used to cycle only through numbers still in the cage and for the recent rail. */
  drawnNumbers: number[]
  onRevealComplete: () => void
}

export function NumberDraw({ phase, drawnNumber, drawnNumbers, onRevealComplete }: NumberDrawProps) {
  const reduceMotion = useReducedMotion()
  const [reelNumber, setReelNumber] = useState<number | null>(null)
  const [landed, setLanded] = useState(false)
  const onCompleteRef = useRef(onRevealComplete)
  onCompleteRef.current = onRevealComplete

  const remaining = useMemo(() => {
    const drawn = new Set(drawnNumbers)
    return Array.from({ length: MAX_NUMBER }, (_, i) => i + 1).filter((n) => !drawn.has(n))
  }, [drawnNumbers])

  const lastDrawn = drawnNumbers.length > 0 ? drawnNumbers[drawnNumbers.length - 1] : null
  const recent = drawnNumbers.slice(-6, -1).reverse()

  useEffect(() => {
    if (phase !== 'spinning') return
    setLanded(false)
    if (reduceMotion) return
    setReelNumber(randomFrom(remaining))
    const id = setInterval(() => setReelNumber((prev) => randomFrom(remaining, prev)), SPIN_TICK_MS)
    return () => clearInterval(id)
  }, [phase, remaining, reduceMotion])

  useEffect(() => {
    if (phase !== 'revealing' || drawnNumber == null) return

    if (reduceMotion) {
      setReelNumber(drawnNumber)
      setLanded(true)
      const t = setTimeout(() => onCompleteRef.current(), 600)
      return () => clearTimeout(t)
    }

    const timers: ReturnType<typeof setTimeout>[] = []
    let elapsed = 0
    const pool = remaining.filter((n) => n !== drawnNumber)
    SETTLE_TICKS_MS.forEach((gap, i) => {
      elapsed += gap
      const isLast = i === SETTLE_TICKS_MS.length - 1
      timers.push(
        setTimeout(() => {
          setReelNumber((prev) => (isLast ? drawnNumber : randomFrom(pool, prev)))
          if (isLast) setLanded(true)
        }, elapsed),
      )
    })
    timers.push(setTimeout(() => onCompleteRef.current(), elapsed + 1100))
    return () => timers.forEach(clearTimeout)
  }, [phase, drawnNumber, reduceMotion, remaining])

  const shown = phase === 'idle' ? lastDrawn : reelNumber
  const column = shown != null ? bingoColumn(shown) : null
  const spinning = phase === 'spinning' || (phase === 'revealing' && !landed)

  return (
    <div className="flex flex-col items-center gap-6 md:flex-row md:items-center md:justify-center md:gap-10">
      <div className="relative flex h-60 w-60 items-center justify-center md:h-72 md:w-72">
        <motion.div
          aria-hidden
          className="absolute inset-0 rounded-full"
          style={{ background: `radial-gradient(circle, ${column?.color ?? '#ffffff'}55 0%, transparent 70%)` }}
          animate={spinning && !reduceMotion ? { scale: [1, 1.12, 1], opacity: [0.6, 1, 0.6] } : { scale: 1, opacity: 0.7 }}
          transition={spinning ? { duration: 0.6, repeat: Infinity, ease: 'easeInOut' } : { duration: 0.4 }}
        />

        <AnimatePresence>
          {landed && !reduceMotion && column && (
            <motion.div key={`ring-${drawnNumber}`} aria-hidden className="pointer-events-none absolute inset-0">
              <motion.div
                className="absolute inset-4 rounded-full border-4"
                style={{ borderColor: column.color }}
                initial={{ scale: 0.9, opacity: 0.8 }}
                animate={{ scale: 1.6, opacity: 0 }}
                transition={{ duration: 0.8, ease: [0.22, 1, 0.36, 1] }}
              />
              {Array.from({ length: BURST_DOTS }).map((_, i) => {
                const angle = (i / BURST_DOTS) * Math.PI * 2
                const distance = 150 + (i % 3) * 18
                return (
                  <motion.span
                    key={i}
                    className="absolute left-1/2 top-1/2 h-3 w-3 rounded-full"
                    style={{ background: i % 2 ? column.color : '#fde047', marginLeft: -6, marginTop: -6 }}
                    initial={{ x: 0, y: 0, scale: 0.4, opacity: 1 }}
                    animate={{ x: Math.cos(angle) * distance, y: Math.sin(angle) * distance, scale: 1, opacity: 0 }}
                    transition={{ duration: 0.75, ease: [0.22, 1, 0.36, 1] }}
                  />
                )
              })}
            </motion.div>
          )}
        </AnimatePresence>

        <motion.div
          className="relative flex h-52 w-52 items-center justify-center rounded-full shadow-[0_18px_40px_rgba(0,0,0,0.35)] md:h-64 md:w-64"
          style={{
            background: column
              ? `radial-gradient(circle at 32% 28%, #ffffffaa 0%, ${column.color} 34%, ${column.shade} 100%)`
              : 'radial-gradient(circle at 32% 28%, #ffffff 0%, #dbeafe 40%, #93c5fd 100%)',
          }}
          animate={
            reduceMotion
              ? { scale: 1 }
              : spinning
                ? { rotate: [0, -7, 6, -4, 0], y: [0, -6, 0, -3, 0], scale: 1 }
                : landed
                  ? { rotate: 0, y: 0, scale: [1, 1.16, 0.97, 1] }
                  : { rotate: 0, y: 0, scale: 1 }
          }
          transition={
            spinning
              ? { duration: 0.45, repeat: Infinity, ease: 'easeInOut' }
              : { duration: 0.55, ease: [0.34, 1.56, 0.64, 1] }
          }
        >
          <div className="flex h-[62%] w-[62%] flex-col items-center justify-center overflow-hidden rounded-full bg-white shadow-[inset_0_4px_10px_rgba(0,0,0,0.18)]">
            {shown != null && column ? (
              <>
                <span className="text-2xl font-black leading-none md:text-3xl" style={{ color: column.color }}>
                  {column.letter}
                </span>
                <div className="relative h-[4.5rem] w-full overflow-hidden md:h-24">
                  <AnimatePresence initial={false}>
                    <motion.span
                      key={spinning ? `${shown}-spin` : `${shown}`}
                      className="absolute inset-0 flex items-center justify-center text-7xl font-black tabular-nums leading-none text-slate-900 md:text-8xl"
                      initial={spinning && !reduceMotion ? { y: '-60%', opacity: 0, filter: 'blur(3px)' } : { opacity: 0 }}
                      animate={{ y: '0%', opacity: 1, filter: 'blur(0px)' }}
                      exit={spinning && !reduceMotion ? { y: '60%', opacity: 0, filter: 'blur(3px)' } : { opacity: 0 }}
                      transition={{ duration: spinning ? 0.06 : 0.2, ease: 'easeOut' }}
                    >
                      {shown}
                    </motion.span>
                  </AnimatePresence>
                </div>
              </>
            ) : phase === 'idle' ? (
              <span className="text-7xl font-black text-slate-300 md:text-8xl">?</span>
            ) : (
              <motion.span
                className="text-5xl font-black text-slate-400"
                animate={{ opacity: [0.3, 1, 0.3] }}
                transition={{ duration: 1, repeat: Infinity }}
              >
                •••
              </motion.span>
            )}
          </div>
          <span
            aria-hidden
            className="pointer-events-none absolute left-[18%] top-[12%] h-[22%] w-[30%] -rotate-[30deg] rounded-full bg-white/40 blur-md"
          />
        </motion.div>

        <span className="sr-only" aria-live="assertive">
          {phase === 'idle' && lastDrawn != null ? `Número sorteado: ${bingoColumn(lastDrawn).letter} ${lastDrawn}` : ''}
        </span>
      </div>

      <div className="flex flex-col items-center gap-2 md:items-start">
        <span className="text-xs font-semibold uppercase tracking-widest text-white/70">Anteriores</span>
        <div className="flex gap-2 md:flex-col">
          <AnimatePresence initial={false} mode="popLayout">
            {recent.length === 0 ? (
              <motion.span key="empty" className="text-sm text-white/60" exit={{ opacity: 0 }}>
                Nenhum ainda
              </motion.span>
            ) : (
              recent.map((n, i) => {
                const c = bingoColumn(n)
                return (
                  <motion.div
                    key={n}
                    layout
                    initial={{ scale: 0, opacity: 0 }}
                    animate={{ scale: 1, opacity: 1 - i * 0.14 }}
                    exit={{ scale: 0, opacity: 0 }}
                    transition={{ type: 'spring', stiffness: 380, damping: 28 }}
                    className="flex h-12 w-12 flex-col items-center justify-center rounded-full text-white shadow-md md:h-14 md:w-14"
                    style={{ background: `radial-gradient(circle at 32% 28%, #ffffff88 0%, ${c.color} 40%, ${c.shade} 100%)` }}
                  >
                    <span className="text-[10px] font-bold leading-none opacity-90">{c.letter}</span>
                    <span className="text-lg font-black leading-none tabular-nums">{n}</span>
                  </motion.div>
                )
              })
            )}
          </AnimatePresence>
        </div>
      </div>
    </div>
  )
}
