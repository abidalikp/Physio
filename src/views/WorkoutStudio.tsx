// ──────────────────────────────────────────────────────────────
// views/WorkoutStudio.tsx — View 1: Live AI Pose Tracker
//
// CRITICAL: All high-frequency state (angles, smoothed EMA,
// debounce timers, phase, reps, fps) lives in useRef. React state
// only updates on discrete events: lifecycle transitions, countdown
// ticks, phase transitions, rep completion, pause toggle, or 1Hz
// telemetry bar sync.
// ──────────────────────────────────────────────────────────────

import {
  useRef, useState, useCallback, useEffect,
} from 'react';
import {
  PoseLandmarker,
  FilesetResolver,
  type NormalizedLandmark,
} from '@mediapipe/tasks-vision';
import { calculateAngle } from '../utils/calculateAngle';
import type { ExerciseConfig, TelemetrySnapshot } from '../types';
import { useVoiceCoach } from '../hooks/useVoiceCoach';
import { SaveSessionModal } from '../components/SaveSessionModal';
import { ExerciseInfoModal } from '../components/ExerciseInfoModal';

// ── Types & Constants ──────────────────────────────────────────

export type WorkoutState = 'IDLE' | 'COUNTDOWN' | 'ACTIVE' | 'COMPLETED';
export type CameraFacing = 'user' | 'environment';

interface ZoomCapabilities extends MediaTrackCapabilities {
  zoom?: { min?: number; max?: number; step?: number };
}

const DEFAULT_CANVAS_W = 960;
const DEFAULT_CANVAS_H = 720;

const COUNTDOWN_SECONDS = 5;
const EMA_ALPHA = 0.3;
const DEBOUNCE_MS = 250;
const VISIBILITY_THRESHOLD = 0.6;
const SHOULDER_PROXIMITY_RATIO = 0.65;

const VISION_WASM_CDN =
  'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm';
const MODEL_CDN =
  'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task';

// ── Validated 5-exercise catalogue ─────────────────────────────

export const EXERCISES: ExerciseConfig[] = [
  {
    id: 'hip-hinge',
    name: 'Standing Hip Hinge',
    description:
      'Stand sideways to the camera. Keep your back straight and hinge forward at the hips, then return to standing.',
    cameraOrientation: 'Side Profile — Face Right',
    targetJoint: 'Hip angle (Shoulder → Hip → Knee)',
    romThresholds: 'Hinge below 120°, return above 160°',
    profile: 'side',
    phases: ['UP', 'DOWN'],
  },
  {
    id: 'glute-bridge',
    name: 'Glute Bridge',
    description:
      'Lie on your back with knees bent, sideways to the camera. Push your hips toward the ceiling, then lower.',
    cameraOrientation: 'Side Profile — Face Right',
    targetJoint: 'Hip angle (Shoulder → Hip → Knee)',
    romThresholds: 'Hips down below 130°, fully raised above 160°',
    profile: 'side',
    phases: ['DOWN', 'UP'],
  },
  {
    id: 'wall-angels',
    name: 'Wall Angels',
    description:
      'Stand facing the camera with your back against a wall. Slide your arms up overhead, then bend elbows down.',
    cameraOrientation: 'Front Profile — Face Camera',
    targetJoint: 'Elbow angle (Shoulder → Elbow → Wrist)',
    romThresholds: 'Elbows bent below 100°, extended above 150°',
    profile: 'front',
    phases: ['DOWN', 'UP'],
  },
  {
    id: 'cat-cow',
    name: 'Cat-Cow',
    description:
      'On all fours, sideways to the camera. Alternate smoothly between arching your back high (Cat) and dipping your belly (Cow).',
    cameraOrientation: 'Side Profile — On All Fours',
    targetJoint: 'Torso Vertical Excursion (Shoulder ↔ Hip)',
    romThresholds: 'Cow (dip) < 0.10, Cat (arch) > 0.18 (normalised)',
    profile: 'side',
    phases: ['CAT', 'COW'],
  },
  {
    id: 'dead-bugs',
    name: 'Dead Bug',
    description:
      'Lie on your back, sideways to the camera. Start with knees in tabletop and extend one leg straight out, then return to tabletop.',
    cameraOrientation: 'Side Profile — Lying on Back',
    targetJoint: 'Knee Extension (Hip → Knee → Ankle)',
    romThresholds: 'Extend leg above 155°, return to tabletop below 110°',
    profile: 'side',
    phases: ['CONTRACTED', 'EXTENDED'],
  },
];

// ── Skeleton connections ───────────────────────────────────────

const POSE_CONNECTIONS: [number, number][] = [
  [0, 1], [1, 2], [2, 3], [3, 7],
  [0, 4], [4, 5], [5, 6], [6, 8],
  [9, 10],
  [11, 12], [11, 23], [12, 24], [23, 24],
  [12, 14], [14, 16],
  [11, 13], [13, 15],
  [24, 26], [26, 28],
  [23, 25], [25, 27],
  [16, 18], [16, 20], [16, 22],
  [15, 17], [15, 19], [15, 21],
  [28, 30], [28, 32],
  [27, 29], [27, 31],
];

const ANGLE_EXERCISE_IDS = new Set([
  'hip-hinge',
  'glute-bridge',
  'wall-angels',
  'dead-bugs',
]);

// ── Helpers ────────────────────────────────────────────────────

function visible(
  lm: NormalizedLandmark | undefined,
  threshold = VISIBILITY_THRESHOLD,
): boolean {
  return !!lm && (lm.visibility ?? 0) >= threshold;
}

function avgVisibility(landmarks: NormalizedLandmark[], indices: number[]): number {
  if (indices.length === 0) return 0;
  let sum = 0;
  for (const idx of indices) {
    sum += landmarks[idx]?.visibility ?? 0;
  }
  return sum / indices.length;
}

/**
 * Resolve active landmarks for the current exercise.
 * Dead Bug and Cat-Cow auto-select whichever side has higher visibility.
 */
function getActiveLandmarkIndices(
  exerciseId: string,
  landmarks: NormalizedLandmark[],
): number[] {
  switch (exerciseId) {
    case 'hip-hinge':
    case 'glute-bridge':
      return [12, 24, 26];
    case 'wall-angels':
      return [12, 14, 16];
    case 'cat-cow': {
      const rightVis = avgVisibility(landmarks, [12, 24]);
      const leftVis  = avgVisibility(landmarks, [11, 23]);
      return rightVis >= leftVis ? [12, 24] : [11, 23];
    }
    case 'dead-bugs': {
      const rightVis = avgVisibility(landmarks, [24, 26, 28]);
      const leftVis  = avgVisibility(landmarks, [23, 25, 27]);
      return rightVis >= leftVis ? [24, 26, 28] : [23, 25, 27];
    }
    default:
      return [];
  }
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number, y: number, w: number, h: number, r: number,
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

// ── Props ──────────────────────────────────────────────────────

interface WorkoutStudioProps {
  targetReps: number;
  onSessionSaved: (pain: number, notes: string, snap: TelemetrySnapshot) => void;
}

// ══════════════════════════════════════════════════════════════════
// Component
// ══════════════════════════════════════════════════════════════════

export function WorkoutStudio({ targetReps, onSessionSaved }: WorkoutStudioProps) {
  // ── UI state (event-driven only) ─────────────────────────────
  const [workoutState, setWorkoutState]         = useState<WorkoutState>('IDLE');
  const [countdownSec, setCountdownSec]         = useState(COUNTDOWN_SECONDS);
  const [repCount, setRepCount]                 = useState(0);
  const [currentPhase, setCurrentPhase]         = useState('IDLE');
  const [isPaused, setIsPaused]                 = useState(false);
  const [selectedExercise, setSelectedExercise] = useState(0);
  const [loading, setLoading]                   = useState(false);
  const [modelReady, setModelReady]             = useState(false);
  const [initError, setInitError]               = useState<string | null>(null);
  const [voiceEnabled, setVoiceEnabled]         = useState(true);
  const [cameraFacing, setCameraFacing]         = useState<CameraFacing>('user');
  const [switchingCamera, setSwitchingCamera]   = useState(false);
  const [videoDims, setVideoDims]               = useState({ width: DEFAULT_CANVAS_W, height: DEFAULT_CANVAS_H });
  const [showInfoModal, setShowInfoModal]       = useState(false);
  const [showSaveModal, setShowSaveModal]       = useState(false);
  const [telemetryDisplay, setTelemetryDisplay] = useState({ fps: 0, elapsed: '00:00', peakRom: 0 });

  const cameraActive = workoutState === 'COUNTDOWN' || workoutState === 'ACTIVE';

  // ── High-frequency refs (NEVER trigger React re-render) ──────
  const workoutStateRef      = useRef<WorkoutState>('IDLE');
  const cameraFacingRef      = useRef<CameraFacing>('user');
  const switchingCameraRef   = useRef(false);
  const countdownEndRef      = useRef(0);
  const lastCountdownRef     = useRef(COUNTDOWN_SECONDS);
  const repsRef              = useRef(0);
  const phaseRef             = useRef('IDLE');
  const feedbackRef          = useRef('Select an exercise and tap Start Workout');
  const angleRef             = useRef(0);
  const smoothedAngleRef     = useRef<number | null>(null);
  const smoothedDistRef      = useRef<number | null>(null);
  const candidatePhaseRef    = useRef<string | null>(null);
  const candidateSinceRef    = useRef(0);
  const peakRomRef           = useRef(0);
  const pausedRef            = useRef(false);
  const sessionStartRef      = useRef(0);
  const fpsCountRef          = useRef(0);
  const fpsTimestampRef      = useRef(0);
  const displayedFpsRef      = useRef(0);
  const selectedExerciseRef  = useRef(0);
  const targetRepsRef        = useRef(targetReps);
  const telemetryThrottleRef = useRef(0);

  useEffect(() => {
    targetRepsRef.current = targetReps;
  }, [targetReps]);

  // Lock background page scrolling while full-screen camera mode is active
  useEffect(() => {
    if (!cameraActive) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [cameraActive]);

  // ── Hardware refs ────────────────────────────────────────────
  const videoRef          = useRef<HTMLVideoElement>(null);
  const canvasRef         = useRef<HTMLCanvasElement>(null);
  const streamRef         = useRef<MediaStream | null>(null);
  const poseLandmarkerRef = useRef<PoseLandmarker | null>(null);
  const rafIdRef          = useRef(0);
  const lastVideoTimeRef  = useRef(-1);
  const snapshotRef       = useRef<TelemetrySnapshot | null>(null);

  // ── Voice coach ──────────────────────────────────────────────
  const { speak, cancel } = useVoiceCoach({ enabled: voiceEnabled });

  // ══════════════════════════════════════════════════════════════
  // 1. MediaPipe init (PRESERVED)
  // ══════════════════════════════════════════════════════════════

  const initModel = useCallback(async () => {
    if (poseLandmarkerRef.current) return;
    setLoading(true);
    setInitError(null);
    try {
      const vision = await FilesetResolver.forVisionTasks(VISION_WASM_CDN);
      poseLandmarkerRef.current = await PoseLandmarker.createFromOptions(vision, {
        baseOptions: { modelAssetPath: MODEL_CDN, delegate: 'GPU' },
        runningMode: 'VIDEO',
        numPoses: 1,
      });
      setModelReady(true);
    } catch (err) {
      console.error('PoseLandmarker init failed:', err);
      setInitError('Failed to load AI model. Check network and try again.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void initModel(); }, [initModel]);

  // ══════════════════════════════════════════════════════════════
  // 2. Camera stop helper & dynamic canvas sync
  // ══════════════════════════════════════════════════════════════

  const syncCanvasDimensions = useCallback(() => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas) return;
    if (video.videoWidth > 0 && video.videoHeight > 0) {
      if (canvas.width !== video.videoWidth || canvas.height !== video.videoHeight) {
        canvas.width  = video.videoWidth;
        canvas.height = video.videoHeight;
        setVideoDims({ width: video.videoWidth, height: video.videoHeight });
      }
    }
  }, []);

  const stopCamera = useCallback((cancelSpeech = true) => {
    if (rafIdRef.current) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = 0;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    if (canvasRef.current) {
      const ctx = canvasRef.current.getContext('2d');
      ctx?.clearRect(0, 0, canvasRef.current.width, canvasRef.current.height);
    }
    if (cancelSpeech) cancel();
    pausedRef.current = false;
    setIsPaused(false);
  }, [cancel]);

  const handleManualStop = useCallback(() => {
    workoutStateRef.current = 'IDLE';
    phaseRef.current = 'IDLE';
    setCurrentPhase('IDLE');
    setWorkoutState('IDLE');
    stopCamera(true);
  }, [stopCamera]);

  // ══════════════════════════════════════════════════════════════
  // 3. Auto-finish & Manual Finish
  // ══════════════════════════════════════════════════════════════

  const triggerAutoFinish = useCallback(() => {
    if (workoutStateRef.current === 'COMPLETED') return;
    workoutStateRef.current = 'COMPLETED';
    setWorkoutState('COMPLETED');

    const durationSeconds = sessionStartRef.current > 0
      ? Math.floor((Date.now() - sessionStartRef.current) / 1000)
      : 0;

    snapshotRef.current = {
      reps:           repsRef.current,
      peakRomAngle:   peakRomRef.current,
      durationSeconds,
      exerciseIdx:    selectedExerciseRef.current,
    };

    speak('Set complete! Great job');
    stopCamera(false);
    setShowSaveModal(true);
  }, [speak, stopCamera]);

  const handleFinishSet = useCallback(() => {
    if (workoutStateRef.current === 'COMPLETED') return;
    workoutStateRef.current = 'COMPLETED';
    setWorkoutState('COMPLETED');

    const durationSeconds =
      workoutState === 'ACTIVE' && sessionStartRef.current > 0
        ? Math.floor((Date.now() - sessionStartRef.current) / 1000)
        : 0;

    snapshotRef.current = {
      reps:           repsRef.current,
      peakRomAngle:   peakRomRef.current,
      durationSeconds,
      exerciseIdx:    selectedExerciseRef.current,
    };
    stopCamera(true);
    setShowSaveModal(true);
  }, [stopCamera, workoutState]);

  // ══════════════════════════════════════════════════════════════
  // 4. Canvas drawing (dynamic dimensions + un-mirrored HUD text)
  // ══════════════════════════════════════════════════════════════

  const drawSkeleton = useCallback(
    (ctx: CanvasRenderingContext2D, landmarks: NormalizedLandmark[], w: number, h: number) => {
      const exercise = EXERCISES[selectedExerciseRef.current]!;
      const activeIds = getActiveLandmarkIndices(exercise.id, landmarks);
      const active = new Set(activeIds);

      ctx.lineWidth = Math.max(3, Math.round(w / 180));
      for (const [i, j] of POSE_CONNECTIONS) {
        const a = landmarks[i];
        const b = landmarks[j];
        if (!visible(a, 0.5) || !visible(b, 0.5)) continue;
        const isActive = active.has(i) && active.has(j);
        ctx.strokeStyle = isActive ? '#00FF88' : 'rgba(0,255,136,0.28)';
        ctx.beginPath();
        ctx.moveTo(a!.x * w, a!.y * h);
        ctx.lineTo(b!.x * w, b!.y * h);
        ctx.stroke();
      }

      const baseRadius = Math.max(4, Math.round(w / 140));
      landmarks.forEach((lm, idx) => {
        if (!visible(lm, 0.5)) return;
        const isActive = active.has(idx);
        ctx.beginPath();
        ctx.arc(lm.x * w, lm.y * h, isActive ? baseRadius + 3 : baseRadius, 0, Math.PI * 2);
        ctx.fillStyle = isActive ? '#00FFAA' : '#FF5555';
        ctx.fill();
        ctx.strokeStyle = '#FFFFFF';
        ctx.lineWidth = isActive ? 2 : 1;
        ctx.stroke();
      });

      if (ANGLE_EXERCISE_IDS.has(exercise.id) && angleRef.current > 0 && activeIds.length >= 3) {
        const pA  = landmarks[activeIds[0]!];
        const vtx = landmarks[activeIds[1]!];
        const pB  = landmarks[activeIds[2]!];
        if (pA && vtx && pB && visible(pA, 0.5) && visible(vtx, 0.5) && visible(pB, 0.5)) {
          const vx = vtx.x * w;
          const vy = vtx.y * h;
          ctx.beginPath();
          ctx.arc(
            vx, vy, Math.max(28, Math.round(w / 20)),
            Math.atan2(pA.y * h - vy, pA.x * w - vx),
            Math.atan2(pB.y * h - vy, pB.x * w - vx),
            false,
          );
          ctx.strokeStyle = 'rgba(255,220,68,0.75)';
          ctx.lineWidth = 3;
          ctx.stroke();
        }
      }
    },
    [],
  );

  const drawHUD = useCallback((ctx: CanvasRenderingContext2D, w: number, h: number) => {
    const exercise = EXERCISES[selectedExerciseRef.current]!;

    // Front camera canvas is CSS-mirrored via scale-x-[-1]; flip X back
    // inside drawHUD so text labels render forward and readable.
    ctx.save();
    if (cameraFacingRef.current === 'user') {
      ctx.translate(w, 0);
      ctx.scale(-1, 1);
    }

    const fontScale = Math.max(1, w / 640);
    // Reserve space at bottom for the full-screen telemetry + action button dock
    const safeBottomY = Math.round(h * 0.78);

    // Live angle pill (above bottom dock, left)
    if (
      workoutStateRef.current === 'ACTIVE' &&
      ANGLE_EXERCISE_IDS.has(exercise.id) &&
      angleRef.current > 0
    ) {
      const pillW = Math.round(112 * fontScale);
      const pillH = Math.round(36 * fontScale);
      const pillX = 16;
      const pillY = safeBottomY - pillH - 8;
      ctx.fillStyle = 'rgba(0,0,0,0.68)';
      roundRect(ctx, pillX, pillY, pillW, pillH, 10);
      ctx.fill();
      ctx.fillStyle = '#00DDFF';
      ctx.font = `bold ${Math.round(18 * fontScale)}px Inter, system-ui, sans-serif`;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(`${angleRef.current.toFixed(1)}°`, pillX + 12, pillY + pillH / 2);
    }

    // Live coaching cue pill (centered above bottom dock)
    if (feedbackRef.current) {
      const cueH = Math.round(34 * fontScale);
      const cueY = safeBottomY;
      const cueW = Math.min(w - 32, Math.round(460 * fontScale));
      const cueX = (w - cueW) / 2;
      ctx.fillStyle = 'rgba(0,0,0,0.62)';
      roundRect(ctx, cueX, cueY, cueW, cueH, 10);
      ctx.fill();
      ctx.fillStyle = '#FFFFFF';
      ctx.font = `600 ${Math.round(13 * fontScale)}px Inter, system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(feedbackRef.current, w / 2, cueY + cueH / 2, cueW - 20);
    }

    ctx.restore();
  }, []);

  // ══════════════════════════════════════════════════════════════
  // 5. Exercise state machines (EMA α=0.3 + 250ms debounce)
  // ══════════════════════════════════════════════════════════════

  const commitPhaseTransition = useCallback(
    (targetPhase: string | null, completionFrom: string, completionTo: string) => {
      if (targetPhase === null || targetPhase === phaseRef.current) {
        candidatePhaseRef.current = null;
        candidateSinceRef.current = 0;
        return;
      }

      const nowMs = performance.now();
      if (candidatePhaseRef.current !== targetPhase) {
        candidatePhaseRef.current = targetPhase;
        candidateSinceRef.current = nowMs;
        return;
      }

      // Must remain past the threshold continuously for >= 250ms
      if (nowMs - candidateSinceRef.current >= DEBOUNCE_MS) {
        const prev = phaseRef.current;
        phaseRef.current = targetPhase;
        setCurrentPhase(targetPhase);
        candidatePhaseRef.current = null;
        candidateSinceRef.current = 0;

        if (prev === completionFrom && phaseRef.current === completionTo) {
          repsRef.current += 1;
          setRepCount(repsRef.current);

          if (repsRef.current >= targetRepsRef.current) {
            triggerAutoFinish();
          } else {
            speak(String(repsRef.current));
          }
        }
      }
    },
    [speak, triggerAutoFinish],
  );

  const processExercise = useCallback(
    (landmarks: NormalizedLandmark[]) => {
      if (workoutStateRef.current !== 'ACTIVE') return;

      const exercise = EXERCISES[selectedExerciseRef.current]!;

      switch (exercise.id) {
        // ── Standing Hip Hinge ─────────────────────────────────
        case 'hip-hinge': {
          const shoulder = landmarks[12];
          const hip      = landmarks[24];
          const knee     = landmarks[26];
          if (!visible(shoulder) || !visible(hip) || !visible(knee)) {
            feedbackRef.current = 'Stand sideways so right shoulder, hip & knee are visible';
            candidatePhaseRef.current = null;
            return;
          }

          const rawAngle = calculateAngle(shoulder!, hip!, knee!);
          const smoothed =
            smoothedAngleRef.current === null
              ? rawAngle
              : EMA_ALPHA * rawAngle + (1 - EMA_ALPHA) * smoothedAngleRef.current;
          smoothedAngleRef.current = smoothed;
          angleRef.current = smoothed;
          if (smoothed > peakRomRef.current) peakRomRef.current = smoothed;

          let targetPhase: string | null = null;
          if (smoothed > 160) {
            targetPhase = 'UP';
            feedbackRef.current = 'Standing tall — hinge forward at the hips';
          } else if (smoothed < 120) {
            targetPhase = 'DOWN';
            feedbackRef.current = 'Good hinge! Return to standing';
          } else {
            feedbackRef.current =
              smoothed > 140 ? 'Hinge deeper…' : 'Almost there — stand up straight';
          }

          commitPhaseTransition(targetPhase, 'DOWN', 'UP');
          break;
        }

        // ── Glute Bridge ───────────────────────────────────────
        case 'glute-bridge': {
          const shoulder = landmarks[12];
          const hip      = landmarks[24];
          const knee     = landmarks[26];
          if (!visible(shoulder) || !visible(hip) || !visible(knee)) {
            feedbackRef.current = 'Lie on your back — camera facing your right side';
            candidatePhaseRef.current = null;
            return;
          }

          const rawAngle = calculateAngle(shoulder!, hip!, knee!);
          const smoothed =
            smoothedAngleRef.current === null
              ? rawAngle
              : EMA_ALPHA * rawAngle + (1 - EMA_ALPHA) * smoothedAngleRef.current;
          smoothedAngleRef.current = smoothed;
          angleRef.current = smoothed;
          if (smoothed > peakRomRef.current) peakRomRef.current = smoothed;

          let targetPhase: string | null = null;
          if (smoothed > 160) {
            targetPhase = 'UP';
            feedbackRef.current = 'Hips high! Hold, then lower slowly';
          } else if (smoothed < 130) {
            targetPhase = 'DOWN';
            feedbackRef.current = 'Resting — push hips up toward the ceiling';
          } else {
            feedbackRef.current = 'Keep pushing up…';
          }

          commitPhaseTransition(targetPhase, 'UP', 'DOWN');
          break;
        }

        // ── Wall Angels ────────────────────────────────────────
        case 'wall-angels': {
          const shoulder = landmarks[12];
          const elbow    = landmarks[14];
          const wrist    = landmarks[16];
          if (!visible(shoulder) || !visible(elbow) || !visible(wrist)) {
            feedbackRef.current = 'Face the camera — keep your right arm clearly visible';
            candidatePhaseRef.current = null;
            return;
          }

          const rawAngle = calculateAngle(shoulder!, elbow!, wrist!);
          const smoothed =
            smoothedAngleRef.current === null
              ? rawAngle
              : EMA_ALPHA * rawAngle + (1 - EMA_ALPHA) * smoothedAngleRef.current;
          smoothedAngleRef.current = smoothed;
          angleRef.current = smoothed;
          if (smoothed > peakRomRef.current) peakRomRef.current = smoothed;

          let targetPhase: string | null = null;
          if (smoothed > 150) {
            targetPhase = 'UP';
            feedbackRef.current = 'Arms extended! Slowly bend elbows down';
          } else if (smoothed < 100) {
            targetPhase = 'DOWN';
            feedbackRef.current = 'Elbows bent — slide arms up the wall';
          } else {
            feedbackRef.current = 'Keep moving…';
          }

          commitPhaseTransition(targetPhase, 'UP', 'DOWN');
          break;
        }

        // ── Cat-Cow (side-profile quadruped torso excursion) ───
        case 'cat-cow': {
          const [sIdx, hIdx] = getActiveLandmarkIndices('cat-cow', landmarks);
          const shoulder = landmarks[sIdx!];
          const hip      = landmarks[hIdx!];
          if (!visible(shoulder) || !visible(hip)) {
            feedbackRef.current = 'On all fours — show your side profile';
            candidatePhaseRef.current = null;
            return;
          }

          const rawYDist = Math.abs(hip!.y - shoulder!.y);
          const smoothedYDist =
            smoothedDistRef.current === null
              ? rawYDist
              : EMA_ALPHA * rawYDist + (1 - EMA_ALPHA) * smoothedDistRef.current;
          smoothedDistRef.current = smoothedYDist;
          angleRef.current = 0;

          let targetPhase: string | null = null;
          if (smoothedYDist < 0.10) {
            targetPhase = 'COW';
            feedbackRef.current = 'Cow — belly dipped. Now arch your back up';
          } else if (smoothedYDist > 0.18) {
            targetPhase = 'CAT';
            feedbackRef.current = 'Cat — back arched! Now dip your belly down';
          } else {
            feedbackRef.current = 'Transition smoothly between Cat & Cow…';
          }

          commitPhaseTransition(targetPhase, 'CAT', 'COW');
          break;
        }

        // ── Dead Bug (sagittal Hip → Knee → Ankle, auto-side) ──
        case 'dead-bugs': {
          const [hIdx, kIdx, aIdx] = getActiveLandmarkIndices('dead-bugs', landmarks);
          const hip   = landmarks[hIdx!];
          const knee  = landmarks[kIdx!];
          const ankle = landmarks[aIdx!];
          if (!visible(hip) || !visible(knee) || !visible(ankle)) {
            feedbackRef.current = 'Lie sideways so hip, knee & ankle are visible';
            candidatePhaseRef.current = null;
            return;
          }

          const rawAngle = calculateAngle(hip!, knee!, ankle!);
          const smoothed =
            smoothedAngleRef.current === null
              ? rawAngle
              : EMA_ALPHA * rawAngle + (1 - EMA_ALPHA) * smoothedAngleRef.current;
          smoothedAngleRef.current = smoothed;
          angleRef.current = smoothed;
          if (smoothed > peakRomRef.current) peakRomRef.current = smoothed;

          let targetPhase: string | null = null;
          if (smoothed < 110) {
            targetPhase = 'CONTRACTED';
            feedbackRef.current = 'Tabletop bent — extend leg straight out';
          } else if (smoothed > 155) {
            targetPhase = 'EXTENDED';
            feedbackRef.current = 'Leg extended! Return knee to tabletop';
          } else {
            feedbackRef.current = 'Keep moving smoothly…';
          }

          commitPhaseTransition(targetPhase, 'EXTENDED', 'CONTRACTED');
          break;
        }
      }
    },
    [commitPhaseTransition],
  );

  // ══════════════════════════════════════════════════════════════
  // 6. requestAnimationFrame render loop (useRef-based)
  // ══════════════════════════════════════════════════════════════

  const renderLoop = useCallback(() => {
    const state = workoutStateRef.current;
    if (state !== 'COUNTDOWN' && state !== 'ACTIVE') return;

    const video          = videoRef.current;
    const canvas         = canvasRef.current;
    const poseLandmarker = poseLandmarkerRef.current;

    // ── Countdown tick management (runs even while frames warm up) ──
    if (state === 'COUNTDOWN') {
      const remainingMs = countdownEndRef.current - Date.now();
      const sec = Math.max(0, Math.ceil(remainingMs / 1000));
      if (sec <= 0) {
        workoutStateRef.current   = 'ACTIVE';
        sessionStartRef.current   = Date.now();
        phaseRef.current          = 'IDLE';
        smoothedAngleRef.current  = null;
        smoothedDistRef.current   = null;
        candidatePhaseRef.current = null;
        candidateSinceRef.current = 0;
        feedbackRef.current       = 'Begin! Move with steady control';
        setCurrentPhase('IDLE');
        setWorkoutState('ACTIVE');
        setCountdownSec(0);
        speak('Begin');
      } else if (sec !== lastCountdownRef.current) {
        lastCountdownRef.current = sec;
        setCountdownSec(sec);
        if (sec === 3 || sec === 2 || sec === 1) {
          speak(String(sec));
        }
      }
    }

    if (!video || !canvas || !poseLandmarker || video.readyState < 2) {
      rafIdRef.current = requestAnimationFrame(renderLoop);
      return;
    }

    // Keep canvas resolution synced to video stream dimensions
    syncCanvasDimensions();

    const w = canvas.width;
    const h = canvas.height;
    const ctx = canvas.getContext('2d')!;
    ctx.clearRect(0, 0, w, h);

    const now = video.currentTime;
    if (now !== lastVideoTimeRef.current) {
      lastVideoTimeRef.current = now;

      fpsCountRef.current++;
      const elapsed = performance.now() - fpsTimestampRef.current;
      if (elapsed >= 1000) {
        displayedFpsRef.current = Math.round((fpsCountRef.current * 1000) / elapsed);
        fpsCountRef.current = 0;
        fpsTimestampRef.current = performance.now();
      }

      const results = poseLandmarker.detectForVideo(video, performance.now());
      if (results.landmarks && results.landmarks.length > 0) {
        const lm = results.landmarks[0]!;
        drawSkeleton(ctx, lm, w, h);

        // Rep state machine NEVER runs during COUNTDOWN
        if (workoutStateRef.current === 'ACTIVE') {
          const exercise = EXERCISES[selectedExerciseRef.current]!;
          const activeIds = getActiveLandmarkIndices(exercise.id, lm);

          // Proximity lockout: shoulder pixel distance > 50% of canvas width
          const lShoulder = lm[11];
          const rShoulder = lm[12];
          const shouldersPresent =
            !!lShoulder && !!rShoulder &&
            (lShoulder.visibility ?? 0) > 0.3 &&
            (rShoulder.visibility ?? 0) > 0.3;
          const shoulderWidthPx = shouldersPresent
            ? Math.hypot((lShoulder.x - rShoulder.x) * w, (lShoulder.y - rShoulder.y) * h)
            : 0;
          const tooClose = shoulderWidthPx > w * SHOULDER_PROXIMITY_RATIO;

          // Active landmark visibility gate (< 0.6)
          const lowVisibility = activeIds.some((id) => !visible(lm[id], VISIBILITY_THRESHOLD));

          if (tooClose || lowVisibility) {
            candidatePhaseRef.current = null;
            candidateSinceRef.current = 0;
            feedbackRef.current = 'Paused: Step back';
            if (!pausedRef.current) {
              pausedRef.current = true;
              setIsPaused(true);
            }
          } else {
            if (pausedRef.current) {
              pausedRef.current = false;
              setIsPaused(false);
            }
            processExercise(lm);
          }
        } else if (workoutStateRef.current === 'COUNTDOWN') {
          feedbackRef.current = 'Get into position — rep counting starts after countdown';
        }
      } else if (workoutStateRef.current === 'ACTIVE') {
        candidatePhaseRef.current = null;
        candidateSinceRef.current = 0;
        feedbackRef.current = 'Paused: Step back';
        if (!pausedRef.current) {
          pausedRef.current = true;
          setIsPaused(true);
        }
      }
    }

    drawHUD(ctx, w, h);

    // Throttled 1Hz telemetry bar sync (only while ACTIVE)
    const nowMs = performance.now();
    if (workoutStateRef.current === 'ACTIVE' && nowMs - telemetryThrottleRef.current > 1000) {
      telemetryThrottleRef.current = nowMs;
      const elapsedSec = Math.max(0, Math.floor((Date.now() - sessionStartRef.current) / 1000));
      const mins = Math.floor(elapsedSec / 60).toString().padStart(2, '0');
      const secs = (elapsedSec % 60).toString().padStart(2, '0');
      setTelemetryDisplay({
        fps:     displayedFpsRef.current,
        elapsed: `${mins}:${secs}`,
        peakRom: peakRomRef.current,
      });
    }

    if (workoutStateRef.current === 'COUNTDOWN' || workoutStateRef.current === 'ACTIVE') {
      rafIdRef.current = requestAnimationFrame(renderLoop);
    }
  }, [drawSkeleton, drawHUD, processExercise, speak, syncCanvasDimensions]);

  // ══════════════════════════════════════════════════════════════
  // 7. Camera start & cleanup
  // ══════════════════════════════════════════════════════════════

  const acquireCameraStream = useCallback(
    async (facing: CameraFacing) => {
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      }

      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: facing,
          aspectRatio: { ideal: 4 / 3 },
          width:  { ideal: DEFAULT_CANVAS_W },
          height: { ideal: DEFAULT_CANVAS_H },
        },
        audio: false,
      });

      // Request widest optical/digital zoom supported (e.g. Android Chrome)
      const track = stream.getVideoTracks()[0];
      if (track) {
        const caps = track.getCapabilities?.() as ZoomCapabilities | undefined;
        if (caps?.zoom?.min !== undefined) {
          await track
            .applyConstraints({
              advanced: [{ zoom: caps.zoom.min }] as unknown as MediaTrackConstraintSet[],
            })
            .catch(() => {});
        }
      }

      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
        syncCanvasDimensions();
      }
      lastVideoTimeRef.current = -1;
    },
    [syncCanvasDimensions],
  );

  const startCamera = useCallback(async () => {
    if (!poseLandmarkerRef.current) {
      await initModel();
      if (!poseLandmarkerRef.current) return;
    }
    try {
      await acquireCameraStream(cameraFacingRef.current);

      // Reset all tracking refs before entering COUNTDOWN
      repsRef.current           = 0;
      phaseRef.current          = 'IDLE';
      feedbackRef.current       = 'Step back into frame…';
      angleRef.current          = 0;
      smoothedAngleRef.current  = null;
      smoothedDistRef.current   = null;
      candidatePhaseRef.current = null;
      candidateSinceRef.current = 0;
      peakRomRef.current        = 0;
      pausedRef.current         = false;
      fpsCountRef.current       = 0;
      fpsTimestampRef.current   = performance.now();
      countdownEndRef.current   = Date.now() + COUNTDOWN_SECONDS * 1000;
      lastCountdownRef.current  = COUNTDOWN_SECONDS;
      workoutStateRef.current   = 'COUNTDOWN';

      setRepCount(0);
      setCurrentPhase('IDLE');
      setIsPaused(false);
      setCountdownSec(COUNTDOWN_SECONDS);
      setTelemetryDisplay({ fps: 0, elapsed: '00:00', peakRom: 0 });
      setWorkoutState('COUNTDOWN');

      speak('Step back into frame');
      rafIdRef.current = requestAnimationFrame(renderLoop);
    } catch (err) {
      console.error('Camera error:', err);
      workoutStateRef.current = 'IDLE';
      setWorkoutState('IDLE');
      feedbackRef.current = 'Camera access denied. Check browser permissions.';
    }
  }, [acquireCameraStream, initModel, renderLoop, speak]);

  const handleFlipCamera = useCallback(async () => {
    if (switchingCameraRef.current) return;
    if (workoutStateRef.current !== 'COUNTDOWN' && workoutStateRef.current !== 'ACTIVE') return;

    switchingCameraRef.current = true;
    setSwitchingCamera(true);

    const nextFacing: CameraFacing =
      cameraFacingRef.current === 'user' ? 'environment' : 'user';
    cameraFacingRef.current = nextFacing;
    setCameraFacing(nextFacing);

    // Pause RAF while swapping tracks; preserve rep count, timer & peak ROM
    if (rafIdRef.current) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = 0;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }

    try {
      await acquireCameraStream(nextFacing);
      smoothedAngleRef.current  = null;
      smoothedDistRef.current   = null;
      candidatePhaseRef.current = null;
      candidateSinceRef.current = 0;
      feedbackRef.current       = 'Camera flipped — resume position';
    } catch (err) {
      console.error('Failed to flip camera:', err);
      // Revert to previous facing mode if rear/front switch failed
      const fallbackFacing: CameraFacing = nextFacing === 'user' ? 'environment' : 'user';
      cameraFacingRef.current = fallbackFacing;
      setCameraFacing(fallbackFacing);
      try {
        await acquireCameraStream(fallbackFacing);
      } catch {
        feedbackRef.current = 'Could not switch camera';
      }
    } finally {
      switchingCameraRef.current = false;
      setSwitchingCamera(false);
      if (workoutStateRef.current === 'COUNTDOWN' || workoutStateRef.current === 'ACTIVE') {
        rafIdRef.current = requestAnimationFrame(renderLoop);
      }
    }
  }, [acquireCameraStream, renderLoop]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      workoutStateRef.current = 'IDLE';
      if (rafIdRef.current) cancelAnimationFrame(rafIdRef.current);
      if (streamRef.current) streamRef.current.getTracks().forEach((t) => t.stop());
    };
  }, []);

  // Release hardware when browser tab is backgrounded
  useEffect(() => {
    const handleVisibility = () => {
      if (document.hidden && (workoutStateRef.current === 'COUNTDOWN' || workoutStateRef.current === 'ACTIVE')) {
        workoutStateRef.current = 'IDLE';
        phaseRef.current = 'IDLE';
        setCurrentPhase('IDLE');
        setWorkoutState('IDLE');
        stopCamera(true);
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, [stopCamera]);

  // ══════════════════════════════════════════════════════════════
  // 8. Modal & Exercise handlers
  // ══════════════════════════════════════════════════════════════

  const resetToIdle = useCallback(() => {
    setShowSaveModal(false);
    snapshotRef.current      = null;
    repsRef.current          = 0;
    phaseRef.current         = 'IDLE';
    peakRomRef.current       = 0;
    smoothedAngleRef.current = null;
    smoothedDistRef.current  = null;
    workoutStateRef.current  = 'IDLE';
    setRepCount(0);
    setCurrentPhase('IDLE');
    setWorkoutState('IDLE');
  }, []);

  const handleSaveSession = useCallback((pain: number, notes: string) => {
    if (snapshotRef.current) onSessionSaved(pain, notes, snapshotRef.current);
    resetToIdle();
  }, [onSessionSaved, resetToIdle]);

  const handleDiscardSession = useCallback(() => {
    resetToIdle();
  }, [resetToIdle]);

  const handleExerciseChange = useCallback((e: React.ChangeEvent<HTMLSelectElement>) => {
    const idx = Number(e.target.value);
    if (Number.isNaN(idx) || !EXERCISES[idx]) return;
    setSelectedExercise(idx);
    selectedExerciseRef.current = idx;
    repsRef.current           = 0;
    phaseRef.current          = 'IDLE';
    angleRef.current          = 0;
    smoothedAngleRef.current  = null;
    smoothedDistRef.current   = null;
    candidatePhaseRef.current = null;
    candidateSinceRef.current = 0;
    peakRomRef.current        = 0;
    feedbackRef.current       = `Ready for ${EXERCISES[idx]!.name}`;
    setRepCount(0);
    setCurrentPhase('IDLE');
  }, []);

  // ══════════════════════════════════════════════════════════════
  // 9. Render
  // ══════════════════════════════════════════════════════════════

  const currentExercise = EXERCISES[selectedExercise]!;
  const phaseLabel =
    workoutState === 'COUNTDOWN'
      ? 'SETUP'
      : isPaused
        ? 'Paused'
        : currentPhase;

  return (
    <div className="flex flex-col items-center gap-4 pb-8">
      {/* Exercise selector + ⓘ info icon + voice coach */}
      <div className="w-full max-w-2xl flex flex-wrap items-center gap-2.5">
        <select
          value={selectedExercise}
          onChange={handleExerciseChange}
          disabled={cameraActive}
          className="bg-white dark:bg-gray-800
                     border border-slate-300 dark:border-gray-700
                     text-slate-800 dark:text-gray-200
                     disabled:opacity-60 disabled:cursor-not-allowed
                     text-sm rounded-xl px-4 py-2.5
                     focus:ring-2 focus:ring-emerald-600 focus:border-emerald-600
                     outline-none cursor-pointer flex-1 min-w-[180px]"
        >
          {EXERCISES.map((ex, i) => (
            <option key={ex.id} value={i}>{ex.name}</option>
          ))}
        </select>

        {/* Info modal trigger */}
        <button
          type="button"
          onClick={() => setShowInfoModal(true)}
          aria-label={`View ${currentExercise.name} setup instructions`}
          title="Exercise setup & ROM guide"
          className="w-10 h-10 shrink-0 rounded-full flex items-center justify-center
                     bg-white dark:bg-gray-800 hover:bg-slate-100 dark:hover:bg-gray-700
                     border border-slate-300 dark:border-gray-700
                     text-slate-700 dark:text-gray-200 font-semibold text-base
                     transition-colors shadow-sm"
        >
          ⓘ
        </button>

        {/* Voice coach toggle */}
        <button
          type="button"
          onClick={() => setVoiceEnabled((v) => !v)}
          className={`flex items-center gap-2 text-sm font-medium px-3 py-2.5 rounded-xl
                      border transition-colors ${
            voiceEnabled
              ? 'bg-indigo-50 dark:bg-indigo-900/60 border-indigo-200 dark:border-indigo-700/60 text-indigo-700 dark:text-indigo-300'
              : 'bg-slate-100 dark:bg-gray-800 border-slate-300 dark:border-gray-700 text-slate-500 dark:text-gray-500'
          }`}
        >
          <span>{voiceEnabled ? '🔊' : '🔇'}</span>
          <span className="hidden sm:inline">Voice Coach</span>
        </button>
      </div>

      {/* Camera viewport: compact preview when IDLE, full-screen fixed overlay when COUNTDOWN/ACTIVE */}
      <div
        className={
          cameraActive
            ? 'fixed inset-0 z-50 w-screen h-[100dvh] bg-black flex items-center justify-center overflow-hidden'
            : 'video-container bg-gray-900 w-full max-w-md aspect-[3/4] md:max-w-2xl md:aspect-[4/3]'
        }
      >
        {/* Aspect-matched inner wrapper + object-contain so 100% of sensor FOV is visible */}
        <div
          style={
            cameraActive
              ? { aspectRatio: `${videoDims.width} / ${videoDims.height}` }
              : undefined
          }
          className={
            cameraActive
              ? 'relative max-w-full max-h-full w-full h-full flex items-center justify-center'
              : 'relative w-full h-full'
          }
        >
          <video
            ref={videoRef}
            autoPlay
            playsInline
            muted
            onLoadedMetadata={syncCanvasDimensions}
            className={`absolute inset-0 w-full h-full object-contain bg-black ${
              cameraFacing === 'user' ? 'scale-x-[-1]' : ''
            }`}
          />
          <canvas
            ref={canvasRef}
            width={DEFAULT_CANVAS_W}
            height={DEFAULT_CANVAS_H}
            className={`absolute inset-0 w-full h-full object-contain pointer-events-none ${
              cameraFacing === 'user' ? 'scale-x-[-1]' : ''
            }`}
          />
        </div>

        {/* Full-screen active HUD overlays */}
        {cameraActive && (
          <>
            {/* Top Bar: Left status pill + Right giant rep counter */}
            <div className="pointer-events-none absolute top-[max(0.75rem,env(safe-area-inset-top))] inset-x-3 sm:inset-x-5 z-20 flex items-start justify-between gap-3">
              {/* Top-Left Pill */}
              <div className="pointer-events-auto flex items-center gap-2 bg-black/55 backdrop-blur-md text-white border border-white/15 rounded-2xl px-3.5 py-2 shadow-lg max-w-[65%]">
                <div className="min-w-0">
                  <div className="text-emerald-400 font-bold text-xs sm:text-sm uppercase tracking-wider truncate">
                    {currentExercise.name}
                  </div>
                  <div className="flex items-center gap-1.5 mt-0.5">
                    <span
                      className={`inline-block w-2 h-2 rounded-full ${
                        isPaused
                          ? 'bg-amber-400'
                          : workoutState === 'COUNTDOWN'
                            ? 'bg-slate-400'
                            : 'bg-emerald-400 animate-pulse'
                      }`}
                    />
                    <span className="text-xs font-semibold text-white/90 uppercase tracking-wide">
                      {phaseLabel}
                    </span>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => void handleFlipCamera()}
                  disabled={switchingCamera}
                  aria-label="Flip front or rear camera"
                  title={cameraFacing === 'user' ? 'Switch to rear camera' : 'Switch to front camera'}
                  className="w-8 h-8 shrink-0 rounded-xl bg-white/10 hover:bg-white/20
                             disabled:opacity-50 flex items-center justify-center text-sm transition-colors"
                >
                  🔄
                </button>

                <button
                  type="button"
                  onClick={() => setVoiceEnabled((v) => !v)}
                  aria-label={voiceEnabled ? 'Mute voice coach' : 'Unmute voice coach'}
                  className="w-8 h-8 shrink-0 rounded-xl bg-white/10 hover:bg-white/20
                             flex items-center justify-center text-sm transition-colors"
                >
                  {voiceEnabled ? '🔊' : '🔇'}
                </button>
              </div>

              {/* Top-Right Giant Rep Counter */}
              <div className="bg-black/55 backdrop-blur-md text-white border-2 border-emerald-400/70 rounded-2xl px-4 sm:px-5 py-2 shadow-xl flex items-baseline gap-1.5 shrink-0">
                <span className="text-5xl sm:text-6xl font-black text-white leading-none tabular-nums">
                  {repCount}
                </span>
                <span className="text-lg sm:text-xl font-bold text-emerald-400 tabular-nums">
                  / {targetReps}
                </span>
              </div>
            </div>

            {/* Center Overlay: 5s Setup Countdown OR Proximity/Visibility Pause */}
            {workoutState === 'COUNTDOWN' && (
              <div className="pointer-events-none absolute inset-0 z-20 flex flex-col items-center justify-center bg-black/50 backdrop-blur-[2px] px-6 text-center">
                <div className="text-8xl sm:text-9xl font-black text-emerald-400 drop-shadow-[0_4px_24px_rgba(0,0,0,0.9)] tabular-nums leading-none">
                  {countdownSec}
                </div>
                <p className="mt-4 text-xl sm:text-2xl font-bold text-white drop-shadow">
                  Step back into frame
                </p>
                <p className="mt-1 text-sm text-gray-200/90">
                  Rep counting starts when countdown finishes
                </p>
              </div>
            )}

            {workoutState === 'ACTIVE' && isPaused && (
              <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center px-4">
                <div className="bg-amber-400/95 text-black font-extrabold text-lg sm:text-xl px-6 py-3 rounded-2xl shadow-2xl border-2 border-amber-200">
                  ⚠️ Paused: Step back
                </div>
              </div>
            )}

            {/* Bottom Dock: Telemetry Strip + Finish/Stop Actions */}
            <div className="absolute inset-x-0 bottom-0 z-20 px-4 pt-3 pb-[max(1rem,env(safe-area-inset-bottom))] flex flex-col items-center gap-2.5 bg-gradient-to-t from-black/75 via-black/40 to-transparent">
              {/* Compact single-row translucent telemetry strip */}
              <div className="w-full max-w-md bg-black/55 backdrop-blur-md text-white border border-white/15 rounded-2xl px-4 py-2 grid grid-cols-3 gap-2 text-center shadow-lg">
                <div>
                  <span className="text-[11px] uppercase tracking-wider text-white/60 block">FPS</span>
                  <span className="text-sm sm:text-base font-bold tabular-nums">{telemetryDisplay.fps}</span>
                </div>
                <div className="border-x border-white/10">
                  <span className="text-[11px] uppercase tracking-wider text-white/60 block">Elapsed</span>
                  <span className="text-sm sm:text-base font-bold tabular-nums">
                    {workoutState === 'COUNTDOWN' ? '00:00' : telemetryDisplay.elapsed}
                  </span>
                </div>
                <div>
                  <span className="text-[11px] uppercase tracking-wider text-white/60 block">Peak ROM</span>
                  <span className="text-sm sm:text-base font-bold tabular-nums">
                    {telemetryDisplay.peakRom > 0 ? `${telemetryDisplay.peakRom.toFixed(0)}°` : '—'}
                  </span>
                </div>
              </div>

              {/* Side-by-side action buttons */}
              <div className="w-full max-w-md flex items-center gap-3">
                <button
                  type="button"
                  onClick={handleFinishSet}
                  className="flex-1 flex items-center justify-center gap-2 bg-emerald-600 hover:bg-emerald-500
                             text-white font-semibold text-sm sm:text-base rounded-xl px-4 py-3 shadow-lg transition-colors"
                >
                  ✓ Finish &amp; Save Set
                </button>
                <button
                  type="button"
                  onClick={handleManualStop}
                  className="flex items-center justify-center gap-2 bg-red-600 hover:bg-red-500
                             text-white font-semibold text-sm sm:text-base rounded-xl px-5 py-3 shadow-lg transition-colors"
                >
                  Stop
                </button>
              </div>
            </div>
          </>
        )}

        {/* Idle / loading overlay with centered ▶ Start Workout inside placeholder */}
        {!cameraActive && (
          <div className="absolute inset-0 flex flex-col items-center justify-center bg-gray-900/95 z-10 px-6 text-center">
            {loading ? (
              <>
                <div className="loading-pulse text-emerald-400 mb-3">
                  <svg className="w-12 h-12" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5}
                      d="M9.75 3.104v5.714a2.25 2.25 0 01-.659 1.591L5 14.5M9.75 3.104c-.251.023-.501.05-.75.082m.75-.082a24.301 24.301 0 014.5 0m0 0v5.714a2.25 2.25 0 00.659 1.591L19 14.5m-4.25-11.396c.251.023.501.05.75.082M19 14.5l-2.47-2.47" />
                  </svg>
                </div>
                <p className="text-gray-400 text-sm">Loading AI model…</p>
              </>
            ) : initError ? (
              <>
                <p className="text-red-400 text-sm text-center max-w-xs">{initError}</p>
                <button
                  type="button"
                  onClick={() => void initModel()}
                  className="mt-3 text-sm text-emerald-400 hover:text-emerald-300 underline"
                >
                  Retry
                </button>
              </>
            ) : (
              <>
                <div className="text-gray-500 mb-3">
                  <svg className="w-16 h-16" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.1}
                      d="M15.75 10.5l4.72-4.72a.75.75 0 011.28.53v11.38a.75.75 0 01-1.28.53l-4.72-4.72M4.5 18.75h9a2.25 2.25 0 002.25-2.25v-9A2.25 2.25 0 0013.5 5.25h-9A2.25 2.25 0 002.25 7.5v9A2.25 2.25 0 004.5 18.75z" />
                  </svg>
                </div>
                <p className="text-gray-300 text-sm font-medium mb-5">
                  {modelReady ? 'AI ready · 5s setup countdown' : 'Initialising AI model…'}
                </p>
                <button
                  type="button"
                  onClick={() => void startCamera()}
                  disabled={loading}
                  className="flex items-center gap-2.5 bg-emerald-600 hover:bg-emerald-500
                             disabled:bg-gray-700 disabled:text-gray-500
                             text-white font-semibold text-base rounded-2xl px-8 py-3.5
                             shadow-xl shadow-emerald-950/50 transition-colors"
                >
                  <span aria-hidden="true">▶</span>
                  <span>Start Workout</span>
                </button>
              </>
            )}
          </div>
        )}
      </div>

      {/* Exercise Info Modal (opened via ⓘ) */}
      {showInfoModal && (
        <ExerciseInfoModal
          exercise={currentExercise}
          onClose={() => setShowInfoModal(false)}
        />
      )}

      {/* Post-Set Pain Modal */}
      {showSaveModal && snapshotRef.current && (
        <SaveSessionModal
          snapshot={snapshotRef.current}
          exerciseName={EXERCISES[snapshotRef.current.exerciseIdx]?.name ?? ''}
          targetReps={targetReps}
          onSave={handleSaveSession}
          onDiscard={handleDiscardSession}
        />
      )}
    </div>
  );
}
