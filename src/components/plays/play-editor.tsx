'use client';

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/contexts/auth-context';
import { usePlays } from '@/hooks/use-plays';
import { usePlayEditorTheme } from '@/hooks/use-play-editor-theme';
import { usePlayEditorHistory, type EditablePlayState } from '@/hooks/use-play-editor-history';
import { PlayDiagramPreview } from './play-diagram-preview';
import {
  Toast,
  ToastClose,
  ToastDescription,
  ToastProvider,
  ToastTitle,
  ToastViewport,
  type ToastProps,
} from '@/components/ui/toast';
import { validateBasketballPlayDocument } from '@/lib/plays/diagram-validation';
import {
  CORE_PLAY_TEMPLATES,
  getTemplateById,
  type PlayTemplate,
} from '@/lib/plays/templates';
import {
  createPlayDiagramDataUrl,
  getCourtSurfaceImageSource,
  getPlayerTokenAppearance,
  getPlayerTokenLabel,
} from '@/lib/plays/play-diagram-render';
import {
  getPlayEditorThemeChrome,
  PLAY_EDITOR_THEME_OPTIONS,
} from '@/lib/plays/play-theme';
import type {
  ActionType,
  AnimationTrigger,
  BasketballPlayDocument,
  CourtTemplate,
  PlayAction,
  PlayActionAnimation,
  PlayObject,
  PlayObjectType,
  PlayPhase,
  PlayType,
  Point2D,
} from '@/lib/plays/diagram-types';
import {
  buildScreenTCapPoints,
  buildStraightPoints,
  buildWavyArrowPoints,
  getActionVisualStyle,
} from '@/lib/plays/action-rendering';
import {
  compilePlayPlayback,
  DEFAULT_ACTION_DURATION_MS,
  getPhaseActionWarnings,
  getTransitionFrame,
  resolvePhaseEndState,
} from '@/lib/plays/play-animation';
import {
  Arrow,
  Circle,
  Group,
  Image as KonvaImage,
  Layer,
  Line,
  Rect,
  Stage,
  Text,
} from 'react-konva/lib/ReactKonvaCore';
import 'konva/lib/shapes/Arrow';
import 'konva/lib/shapes/Circle';
import 'konva/lib/shapes/Image';
import 'konva/lib/shapes/Line';
import 'konva/lib/shapes/Rect';
import 'konva/lib/shapes/Text';
import type { Group as KonvaGroup } from 'konva/lib/Group';

const NORMALIZED_SIZE = 1000;
const DESKTOP_STAGE_SIZE = 720;
const MOBILE_STAGE_SIZE = 340;
const PLAYBACK_SPEED_OPTIONS = [0.5, 1, 1.5, 2] as const;

type ToastVariant = NonNullable<ToastProps['variant']>;

interface EditorToast {
  id: string;
  title: string;
  description?: string;
  variant: ToastVariant;
}

interface PlayEditorProps {
  playId?: string;
  initialTemplateId?: string;
}

interface PlaybackState {
  isPlaying: boolean;
  phaseIndex: number;
  elapsedMs: number;
  finished?: boolean;
}

function formatPlaybackTime(elapsedMs: number): string {
  const tenths = Math.floor(elapsedMs / 100);
  const minutes = Math.floor(tenths / 600);
  const seconds = String(Math.floor(tenths / 10) % 60).padStart(2, '0');
  return `${minutes}:${seconds}.${tenths % 10}`;
}

function uid(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 11)}`;
}

function clamp(value: number): number {
  return Math.max(0, Math.min(NORMALIZED_SIZE, value));
}

function cloneObject(object: PlayObject, preserveId = false): PlayObject {
  return {
    ...object,
    id: preserveId ? object.id : uid('obj'),
    position: { ...object.position },
  };
}

function cloneAction(action: PlayAction, objectIdMap: Record<string, string>, clearActions = false): PlayAction {
  return {
    ...action,
    id: uid('act'),
    from: { ...action.from },
    to: { ...action.to },
    fromObjectId: action.fromObjectId ? objectIdMap[action.fromObjectId] : undefined,
    toObjectId: action.toObjectId ? objectIdMap[action.toObjectId] : undefined,
    animation: action.animation
      ? {
          trigger: action.animation.trigger,
          durationMs: action.animation.durationMs,
        }
      : undefined,
    ...(clearActions ? { type: 'cut' as ActionType } : {}),
  };
}

function createEmptyPhase(name = 'Phase'): PlayPhase {
  return {
    id: uid('phase'),
    name,
    objects: [],
    actions: [],
    ballOwnerObjectId: undefined,
  };
}

function stageToNormalized(stageCoord: number, stageSize: number): number {
  return clamp((stageCoord / stageSize) * NORMALIZED_SIZE);
}

function normalizedToStage(normCoord: number, stageSize: number): number {
  return (normCoord / NORMALIZED_SIZE) * stageSize;
}

function parseTags(tagsInput: string): string[] {
  return Array.from(new Set(tagsInput.split(',').map((tag) => tag.trim()).filter(Boolean)));
}

function ensureActionAnimation(action: PlayAction): PlayActionAnimation {
  return {
    trigger: action.animation?.trigger || 'after_previous',
    durationMs: Math.max(120, action.animation?.durationMs || DEFAULT_ACTION_DURATION_MS),
  };
}

function isPlayerObjectType(type: PlayObjectType): boolean {
  return type === 'offense_player' || type === 'defense_player';
}

function formatObjectLabel(object: PlayObject): string {
  return getPlayerTokenLabel(object) || object.type;
}

function cloneDiagram(diagram: BasketballPlayDocument): BasketballPlayDocument {
  return {
    schemaVersion: 1,
    courtTemplate: diagram.courtTemplate,
    phases: diagram.phases.map((phase) => ({
      id: phase.id,
      name: phase.name,
      notes: phase.notes,
      ballOwnerObjectId: phase.ballOwnerObjectId,
      objects: phase.objects.map((object) => ({
        ...object,
        position: { ...object.position },
      })),
      actions: phase.actions.map((action) => ({
        ...action,
        from: { ...action.from },
        to: { ...action.to },
        animation: action.animation
          ? {
              trigger: action.animation.trigger,
              durationMs: action.animation.durationMs,
            }
          : undefined,
      })),
    })),
  };
}

function defaultStateFromTemplate(template: PlayTemplate): EditablePlayState {
  return {
    name: template.name,
    description: template.description,
    playType: template.playType,
    courtTemplate: template.courtTemplate,
    tagsInput: template.tags.join(', '),
    diagram: cloneDiagram(template.diagram),
    version: 1,
    thumbnailDataUrl: null,
  };
}

export function PlayEditor({ playId, initialTemplateId }: PlayEditorProps) {
  const router = useRouter();
  const stageRef = useRef<any>(null);
  const possessionBallRef = useRef<KonvaGroup>(null);
  const courtContainerRef = useRef<HTMLDivElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const lastFrameTsRef = useRef<number | null>(null);
  const saveInFlightRef = useRef(false);
  const { currentTeam, teamMemberships } = useAuth();
  const { getPlay, createPlay, updatePlay, isLoading } = usePlays();
  const { theme: editorTheme, setTheme: setEditorTheme } = usePlayEditorTheme();

  const [isSaving, setIsSaving] = useState(false);
  const [editorMode, setEditorMode] = useState<'edit' | 'watch'>('edit');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadedPlayKey, setLoadedPlayKey] = useState<string | null>(null);
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);
  const [activePhaseIndex, setActivePhaseIndex] = useState(0);
  const [selectedObjectId, setSelectedObjectId] = useState<string | null>(null);
  const [selectedActionId, setSelectedActionId] = useState<string | null>(null);
  const [actionDragPreview, setActionDragPreview] = useState<{
    actionId: string; key: 'from' | 'to'; position: Point2D;
  } | null>(null);
  const [selectedActionType, setSelectedActionType] = useState<ActionType>('cut');
  const [isMobile, setIsMobile] = useState(false);
  const [availableCourtSize, setAvailableCourtSize] = useState(DESKTOP_STAGE_SIZE);
  const [templateToLoad, setTemplateToLoad] = useState('');
  const [toasts, setToasts] = useState<EditorToast[]>([]);
  const [courtImage, setCourtImage] = useState<HTMLImageElement | null>(null);
  const [courtImageStatus, setCourtImageStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [playbackSpeed, setPlaybackSpeed] = useState<(typeof PLAYBACK_SPEED_OPTIONS)[number]>(1);
  const [playbackState, setPlaybackState] = useState<PlaybackState>({
    isPlaying: false,
    phaseIndex: 0,
    elapsedMs: 0,
  });

  const { play, setPlay, resetPlay, recordSavedPlay, undo, redo, canUndo, canRedo } = usePlayEditorHistory(() =>
    defaultStateFromTemplate(getTemplateById(initialTemplateId))
  );

  const stageSize = Math.max(160, Math.min(isMobile ? MOBILE_STAGE_SIZE : DESKTOP_STAGE_SIZE, availableCourtSize));
  const themeChrome = useMemo(
    () => getPlayEditorThemeChrome(editorTheme),
    [editorTheme]
  );

  const membership = teamMemberships.find((item) => item.team.id === currentTeam?.id);
  const playKey = playId && currentTeam ? `${currentTeam.id}:${playId}` : null;
  const isPlayLoading = !!playId && (!playKey || loadedPlayKey !== playKey);
  const canEdit = membership?.role === 'coach' || membership?.role === 'admin';
  const isWatching = editorMode === 'watch';
  const isPlaybackPreviewing =
    playbackState.isPlaying || playbackState.elapsedMs > 0;
  const editingEnabled = canEdit && !isMobile && !isWatching && !isPlaybackPreviewing && !isPlayLoading && !isSaving;
  const readOnlyMessage = !canEdit
    ? 'You can view this play, but only coaches/admins can edit plays.'
    : isMobile
    ? 'Mobile view is read-only in V1. Open on desktop to edit this play.'
    : null;

  const safeActivePhaseIndex = Math.max(
    0,
    Math.min(activePhaseIndex, Math.max(0, play.diagram.phases.length - 1))
  );
  const activePhase = play.diagram.phases[safeActivePhaseIndex] || play.diagram.phases[0];

  const compiledPlayback = useMemo(
    () => compilePlayPlayback(play.diagram),
    [play.diagram]
  );
  const phaseStartTimes = useMemo(() => {
    const starts = [0];
    for (const transition of compiledPlayback.transitions) {
      starts.push(starts[starts.length - 1] + transition.timeline.totalDurationMs);
    }
    return starts;
  }, [compiledPlayback.transitions]);
  const totalPlaybackMs = phaseStartTimes[phaseStartTimes.length - 1];
  const playbackPositionMs = Math.min(
    totalPlaybackMs,
    (phaseStartTimes[playbackState.phaseIndex] ?? 0) + playbackState.elapsedMs
  );
  const activeTransition = compiledPlayback.transitions[playbackState.phaseIndex];
  const playbackFrame = useMemo(() => {
    if (!activeTransition) {
      return null;
    }
    return getTransitionFrame(activeTransition, playbackState.elapsedMs);
  }, [activeTransition, playbackState.elapsedMs]);

  const displayPhaseIndex = isPlaybackPreviewing
    ? Math.min(playbackState.phaseIndex, play.diagram.phases.length - 1)
    : safeActivePhaseIndex;
  const displayPhase = play.diagram.phases[displayPhaseIndex] || play.diagram.phases[0];

  const displayPositions = useMemo(() => {
    const map: Record<string, { x: number; y: number }> = {};
    const sourcePhase = displayPhase || activePhase;
    if (!sourcePhase) {
      return map;
    }

    for (const object of sourcePhase.objects) {
      map[object.id] = { ...object.position };
    }

    if (playbackFrame) {
      for (const [objectId, position] of Object.entries(playbackFrame.positions)) {
        map[objectId] = { ...position };
      }
    }

    return map;
  }, [displayPhase, activePhase, playbackFrame]);

  const currentBallOwnerObjectId = playbackFrame
    ? playbackFrame.ballOwnerObjectId
    : compiledPlayback.phaseStartOwners[displayPhaseIndex] || null;
  const ballPosition = isWatching && isPlaybackPreviewing && playbackFrame
    ? playbackFrame.ballPosition
    : currentBallOwnerObjectId ? displayPositions[currentBallOwnerObjectId] : null;
  const ballInFlight = isWatching && isPlaybackPreviewing && playbackFrame?.ballInFlight;
  const ballOffset = ballInFlight ? 0 : 17;
  const ballX = ballPosition ? normalizedToStage(ballPosition.x, stageSize) + ballOffset : 0;
  const ballY = ballPosition ? normalizedToStage(ballPosition.y, stageSize) + ballOffset : 0;
  const phaseWarnings = useMemo(
    () => (activePhase ? getPhaseActionWarnings(activePhase) : []),
    [activePhase]
  );
  const canAnimate = play.diagram.phases.length > 1 && compiledPlayback.transitions.length > 0;
  const navigationPhaseIndex = isPlaybackPreviewing
    ? playbackState.phaseIndex
    : safeActivePhaseIndex;
  const isFirstPhase = navigationPhaseIndex <= 0;
  const isLastPhase = navigationPhaseIndex >= play.diagram.phases.length - 1;

  const allTags = useMemo(() => parseTags(play.tagsInput), [play.tagsInput]);
  const selectedObject = useMemo(
    () => activePhase?.objects.find((object) => object.id === selectedObjectId) || null,
    [activePhase, selectedObjectId]
  );
  const selectedAction = useMemo(
    () => activePhase?.actions.find((action) => action.id === selectedActionId) || null,
    [activePhase, selectedActionId]
  );
  const actionSource = activePhase.objects.find((object) => object.id === selectedObjectId)
    || activePhase.objects.find((object) => object.id === selectedAction?.fromObjectId)
    || activePhase.objects.find((object) => object.id === activePhase.ballOwnerObjectId)
    || activePhase.objects[0];

  const showToast = useCallback(
    (title: string, description: string | undefined, variant: ToastVariant) => {
      const id = uid('toast');
      setToasts((prev) => [...prev, { id, title, description, variant }]);
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((toast) => toast.id !== id));
      }, 3500);
    },
    []
  );

  useEffect(() => {
    const updateLayout = () => {
      if (typeof window === 'undefined') return;
      setIsMobile(window.innerWidth < 768);
    };

    updateLayout();
    window.addEventListener('resize', updateLayout);
    return () => window.removeEventListener('resize', updateLayout);
  }, []);

  useEffect(() => {
    const container = courtContainerRef.current;
    if (!container) return;
    const updateSize = () => setAvailableCourtSize(Math.floor(container.clientWidth));
    updateSize();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(updateSize);
    observer.observe(container);
    return () => observer.disconnect();
  }, [isPlayLoading, loadError, isWatching]);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const image = new window.Image();
    let cancelled = false;
    const nextSource = getCourtSurfaceImageSource({
      courtTemplate: play.courtTemplate,
      theme: editorTheme,
      idPrefix: `editor-court-${play.courtTemplate}-${editorTheme}`,
    });

    setCourtImageStatus('loading');
    image.onload = () => {
      if (cancelled) return;
      setCourtImage(image);
      setCourtImageStatus('ready');
    };
    image.onerror = () => {
      if (cancelled) return;
      console.error('Failed to load court template:', nextSource);
      setCourtImage(null);
      setCourtImageStatus('error');
    };
    image.src = nextSource;

    return () => {
      cancelled = true;
      image.onload = null;
      image.onerror = null;
    };
  }, [editorTheme, play.courtTemplate]);

  useEffect(() => {
    let cancelled = false;

    if (!playId || !playKey) {
      return () => {
        cancelled = true;
      };
    }

    const load = async () => {
      setLoadError(null);
      setLoadedPlayKey(null);
      try {
        const data = await getPlay(playId);
        if (cancelled) return;

        if (!data) {
          setLoadError('Play not found or you do not have access to it.');
          return;
        }

        const validation = validateBasketballPlayDocument(data.diagram);
        if (!validation.valid) {
          setLoadError(`This saved diagram could not be opened: ${validation.error}. The saved play has not been changed.`);
          return;
        }

        resetPlay({
          id: data.id,
          name: data.name,
          description: data.description || '',
          playType: data.play_type,
          courtTemplate: data.court_template,
          tagsInput: (data.tags || []).join(', '),
          diagram: cloneDiagram(data.diagram),
          version: data.version,
          thumbnailDataUrl: data.thumbnail_data_url,
        });
        setActivePhaseIndex(0);
        setHasUnsavedChanges(false);
        setPlaybackState({
          isPlaying: false,
          phaseIndex: 0,
          elapsedMs: 0,
        });
        if (rafRef.current !== null) {
          window.cancelAnimationFrame(rafRef.current);
          rafRef.current = null;
        }
        lastFrameTsRef.current = null;
        setLoadedPlayKey(playKey);
      } catch (error) {
        if (!cancelled) {
          console.error('Unable to load play:', error);
          setLoadError('This play could not be loaded. Reload the page to try again.');
        }
      }
    };

    void load();

    return () => {
      cancelled = true;
    };
  }, [playId, playKey, getPlay, resetPlay]);

  useEffect(() => {
    if (!hasUnsavedChanges) return;
    const warnBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warnBeforeUnload);
    return () => window.removeEventListener('beforeunload', warnBeforeUnload);
  }, [hasUnsavedChanges]);

  const markChanged = useCallback(() => {
    setHasUnsavedChanges(true);
    setPlaybackState((prev) => ({
      ...prev,
      isPlaying: false,
      elapsedMs: 0,
    }));
    lastFrameTsRef.current = null;
  }, []);

  const stopAnimationLoop = useCallback(() => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    lastFrameTsRef.current = null;
  }, []);

  const restoreEdit = useCallback((direction: 'undo' | 'redo') => {
    if (!editingEnabled || (direction === 'undo' ? !canUndo : !canRedo)) return;
    if (direction === 'undo') undo();
    else redo();
    setSelectedObjectId(null);
    setSelectedActionId(null);
    markChanged();
  }, [editingEnabled, canUndo, canRedo, undo, redo, markChanged]);

  const jumpToPhase = useCallback(
    (nextPhaseIndex: number, keepPlaying = false) => {
      const clampedIndex = Math.max(
        0,
        Math.min(nextPhaseIndex, Math.max(0, play.diagram.phases.length - 1))
      );
      const isPlaying = keepPlaying && clampedIndex < play.diagram.phases.length - 1;
      setActivePhaseIndex(clampedIndex);
      setPlaybackState({
        isPlaying,
        phaseIndex: clampedIndex,
        elapsedMs: 0,
      });
      if (isPlaying) lastFrameTsRef.current = null;
      else stopAnimationLoop();
    },
    [play.diagram.phases.length, stopAnimationLoop]
  );

  const startPlayback = useCallback(
    (fromPhaseIndex: number) => {
      setEditorMode('watch');
      const clampedIndex = Math.max(
        0,
        Math.min(fromPhaseIndex, Math.max(0, play.diagram.phases.length - 1))
      );
      setActivePhaseIndex(clampedIndex);
      setPlaybackState({
        isPlaying: true,
        phaseIndex: clampedIndex,
        elapsedMs: 0,
      });
      lastFrameTsRef.current = null;
    },
    [play.diagram.phases.length]
  );

  const seekPlayback = (timeMs: number) => {
    const position = Math.max(0, Math.min(timeMs, totalPlaybackMs));
    const nextPhase = phaseStartTimes.findIndex(start => start > position);
    const phaseIndex = nextPhase === -1 ? phaseStartTimes.length - 1 : nextPhase - 1;
    stopAnimationLoop();
    setActivePhaseIndex(phaseIndex);
    setPlaybackState({
      isPlaying: false,
      phaseIndex,
      elapsedMs: position - phaseStartTimes[phaseIndex],
    });
  };

  const togglePlayback = useCallback(() => {
    if (play.diagram.phases.length <= 1) {
      return;
    }
    setEditorMode('watch');

    setPlaybackState((prev) => {
      const hasReachedEnd =
        prev.phaseIndex >= play.diagram.phases.length - 1;
      if (hasReachedEnd) {
        return {
          isPlaying: true,
          phaseIndex: 0,
          elapsedMs: 0,
        };
      }

      return {
        ...prev,
        isPlaying: !prev.isPlaying,
          finished: false,
      };
    });
    lastFrameTsRef.current = null;
  }, [play.diagram.phases.length]);

  useEffect(() => {
    if (!playbackState.isPlaying) {
      stopAnimationLoop();
      return;
    }

    const step = (timestamp: number) => {
      if (lastFrameTsRef.current === null) {
        lastFrameTsRef.current = timestamp;
      }
      const deltaMs = timestamp - lastFrameTsRef.current;
      lastFrameTsRef.current = timestamp;

      setPlaybackState((prev) => {
        if (!prev.isPlaying) {
          return prev;
        }

        const transitions = compiledPlayback.transitions;
        if (!transitions.length) {
          return {
            isPlaying: false,
            phaseIndex: Math.max(0, play.diagram.phases.length - 1),
            elapsedMs: 0,
          };
        }

        if (prev.phaseIndex >= play.diagram.phases.length - 1) {
          return {
            isPlaying: false,
            phaseIndex: play.diagram.phases.length - 1,
            elapsedMs: 0,
          };
        }

        let nextPhaseIndex = prev.phaseIndex;
        let nextElapsed = prev.elapsedMs + deltaMs * playbackSpeed;

        while (nextPhaseIndex < transitions.length) {
          const transitionDuration = transitions[nextPhaseIndex].timeline.totalDurationMs;
          if (nextElapsed < transitionDuration) {
            break;
          }

          nextElapsed -= transitionDuration;
          nextPhaseIndex += 1;
        }

        if (nextPhaseIndex >= transitions.length) {
          return {
            isPlaying: false,
            phaseIndex: play.diagram.phases.length - 1,
            elapsedMs: 0,
            finished: true,
          };
        }

        return {
          isPlaying: true,
          phaseIndex: nextPhaseIndex,
          elapsedMs: nextElapsed,
        };
      });

      rafRef.current = window.requestAnimationFrame(step);
    };

    rafRef.current = window.requestAnimationFrame(step);
    return () => stopAnimationLoop();
  }, [
    compiledPlayback.transitions,
    play.diagram.phases.length,
    playbackState.isPlaying,
    playbackSpeed,
    stopAnimationLoop,
  ]);

  useEffect(() => {
    if (playbackState.phaseIndex !== safeActivePhaseIndex) {
      setActivePhaseIndex(playbackState.phaseIndex);
    }
  }, [playbackState.phaseIndex, safeActivePhaseIndex]);

  useEffect(() => {
    if (safeActivePhaseIndex !== activePhaseIndex) {
      setActivePhaseIndex(safeActivePhaseIndex);
    }
  }, [activePhaseIndex, safeActivePhaseIndex]);

  useEffect(() => {
    const maxIndex = Math.max(0, play.diagram.phases.length - 1);
    if (playbackState.phaseIndex > maxIndex) {
      setPlaybackState({
        isPlaying: false,
        phaseIndex: maxIndex,
        elapsedMs: 0,
      });
      stopAnimationLoop();
    }
  }, [play.diagram.phases.length, playbackState.phaseIndex, stopAnimationLoop]);

  const updateActivePhase = useCallback(
    (nextPhase: PlayPhase) => {
      setPlay((prev) => {
        const phases = prev.diagram.phases.map((phase, index) =>
          index === safeActivePhaseIndex ? nextPhase : phase
        );

        return {
          ...prev,
          diagram: {
            ...prev.diagram,
            phases,
          },
        };
      });
      markChanged();
    },
    [markChanged, safeActivePhaseIndex, setPlay]
  );

  const updatePhaseName = useCallback(
    (index: number, name: string) => {
      setPlay((prev) => ({
        ...prev,
        diagram: {
          ...prev.diagram,
          phases: prev.diagram.phases.map((phase, phaseIndex) =>
            phaseIndex === index ? { ...phase, name } : phase
          ),
        },
      }));
      markChanged();
    },
    [markChanged, setPlay]
  );

  const addObject = useCallback(
    (type: PlayObjectType, label?: string) => {
      if (!activePhase || !editingEnabled) return;

      const baseObject: PlayObject = {
        id: uid('obj'),
        type,
        label,
        position: {
          x: 500 + (activePhase.objects.length % 5) * 50 - 100,
          y: 650 - (activePhase.objects.length % 3) * 70,
        },
        size: 20,
      };

      if (type === 'text') {
        baseObject.label = label || 'TEXT';
      }

      if (type === 'shape_rect') {
        baseObject.width = 100;
        baseObject.height = 60;
      }

      if (type === 'shape_circle') {
        baseObject.size = 40;
      }

      const shouldSetInitialOwner =
        (type === 'offense_player' || type === 'defense_player') &&
        activePhase.ballOwnerObjectId === undefined &&
        !activePhase.objects.some((object) =>
          object.type === 'offense_player' || object.type === 'defense_player'
        );

      updateActivePhase({
        ...activePhase,
        objects: [...activePhase.objects, baseObject],
        ballOwnerObjectId: shouldSetInitialOwner
          ? baseObject.id
          : activePhase.ballOwnerObjectId,
      });
      setSelectedObjectId(baseObject.id);
    },
    [activePhase, editingEnabled, updateActivePhase]
  );

  const addAction = useCallback(
    (type: ActionType) => {
      if (!activePhase || !editingEnabled) return;

      const sourceObject = actionSource;

      if (!sourceObject) {
        showToast('Add a player first', 'Place an object on court before creating an action.', 'warning');
        return;
      }

      const targetObject = type === 'pass' || type === 'handoff'
        ? activePhase.objects.find(
            (object) => isPlayerObjectType(object.type) && object.id !== sourceObject.id
          )
        : undefined;

      const nextAction: PlayAction = {
        id: uid('act'),
        type,
        from: { ...sourceObject.position },
        to: targetObject ? { ...targetObject.position } : {
          x: clamp(sourceObject.position.x + 140),
          y: clamp(sourceObject.position.y - 80),
        },
        fromObjectId: sourceObject.id,
        toObjectId: targetObject?.id,
        animation: {
          trigger: 'after_previous',
          durationMs: DEFAULT_ACTION_DURATION_MS,
        },
      };

      updateActivePhase({
        ...activePhase,
        actions: [...activePhase.actions, nextAction],
      });
      setSelectedActionId(nextAction.id);
      setSelectedObjectId(null);
      setSelectedActionType(type);
    },
    [activePhase, actionSource, editingEnabled, showToast, updateActivePhase]
  );

  const removeSelectedObject = useCallback(() => {
    if (!activePhase || !selectedObjectId || !editingEnabled) return;

    updateActivePhase({
      ...activePhase,
      objects: activePhase.objects.filter((object) => object.id !== selectedObjectId),
      actions: activePhase.actions.filter(
        (action) => action.fromObjectId !== selectedObjectId && action.toObjectId !== selectedObjectId
      ),
      ballOwnerObjectId:
        activePhase.ballOwnerObjectId === selectedObjectId
          ? undefined
          : activePhase.ballOwnerObjectId,
    });
    setSelectedObjectId(null);
  }, [activePhase, selectedObjectId, editingEnabled, updateActivePhase]);

  const removeSelectedAction = useCallback(() => {
    if (!activePhase || !selectedActionId || !editingEnabled) return;

    updateActivePhase({
      ...activePhase,
      actions: activePhase.actions.filter((action) => action.id !== selectedActionId),
    });
    setSelectedActionId(null);
  }, [activePhase, selectedActionId, editingEnabled, updateActivePhase]);

  useEffect(() => {
    if (!editingEnabled) return;

    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }

      if ((event.metaKey || event.ctrlKey) && ['z', 'y'].includes(event.key.toLowerCase())) {
        event.preventDefault();
        restoreEdit(event.shiftKey || event.key.toLowerCase() === 'y' ? 'redo' : 'undo');
        return;
      }
      if (event.key !== 'Backspace' && event.key !== 'Delete') return;

      if (selectedObjectId) {
        event.preventDefault();
        removeSelectedObject();
        return;
      }

      if (selectedActionId) {
        event.preventDefault();
        removeSelectedAction();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [editingEnabled, selectedObjectId, selectedActionId, removeSelectedObject, removeSelectedAction, restoreEdit]);

  const duplicatePhase = useCallback(
    (clearActions = false) => {
      if (!activePhase || !editingEnabled) return;

      const phaseEndState = clearActions
        ? resolvePhaseEndState(
            activePhase,
            compiledPlayback.phaseStartOwners[safeActivePhaseIndex] || null
          )
        : null;
      const objectIdMap: Record<string, string> = {};
      const objects = activePhase.objects.map((object) => {
        const copy = cloneObject(object, true);
        if (phaseEndState?.positions[object.id]) {
          copy.position = { ...phaseEndState.positions[object.id] };
        }
        objectIdMap[object.id] = copy.id;
        return copy;
      });

      const actions = clearActions
        ? []
        : activePhase.actions.map((action) => cloneAction(action, objectIdMap));
      const nextBallOwnerObjectId =
        phaseEndState
          ? phaseEndState.ballOwnerObjectId
          : typeof activePhase.ballOwnerObjectId === 'string'
          ? objectIdMap[activePhase.ballOwnerObjectId] || undefined
          : activePhase.ballOwnerObjectId;

      const nextPhase: PlayPhase = {
        id: uid('phase'),
        name: `Phase ${play.diagram.phases.length + 1}`,
        notes: activePhase.notes,
        objects,
        actions,
        ballOwnerObjectId: nextBallOwnerObjectId,
      };

      setPlay((prev) => ({
        ...prev,
        diagram: {
          ...prev.diagram,
          phases: [...prev.diagram.phases, nextPhase],
        },
      }));
      setActivePhaseIndex(play.diagram.phases.length);
      setPlaybackState({
        isPlaying: false,
        phaseIndex: play.diagram.phases.length,
        elapsedMs: 0,
      });
      stopAnimationLoop();
      markChanged();
    },
    [
      activePhase,
      compiledPlayback.phaseStartOwners,
      editingEnabled,
      markChanged,
      play.diagram.phases.length,
      safeActivePhaseIndex,
      stopAnimationLoop,
      setPlay,
    ]
  );

  const addEmptyPhase = useCallback(() => {
    if (!editingEnabled) return;

    const nextPhase = createEmptyPhase(`Phase ${play.diagram.phases.length + 1}`);
    setPlay((prev) => ({
      ...prev,
      diagram: {
        ...prev.diagram,
        phases: [...prev.diagram.phases, nextPhase],
      },
    }));
    setActivePhaseIndex(play.diagram.phases.length);
    setPlaybackState({
      isPlaying: false,
      phaseIndex: play.diagram.phases.length,
      elapsedMs: 0,
    });
    stopAnimationLoop();
    markChanged();
  }, [editingEnabled, markChanged, play.diagram.phases.length, stopAnimationLoop, setPlay]);

  const removePhase = useCallback(
    (index: number) => {
      if (!editingEnabled || play.diagram.phases.length <= 1) return;

      setPlay((prev) => ({
        ...prev,
        diagram: {
          ...prev.diagram,
          phases: prev.diagram.phases.filter((_, phaseIndex) => phaseIndex !== index),
        },
      }));
      const nextPhaseIndex = Math.max(
        0,
        Math.min(safeActivePhaseIndex, play.diagram.phases.length - 2)
      );
      setActivePhaseIndex(nextPhaseIndex);
      setPlaybackState({
        isPlaying: false,
        phaseIndex: nextPhaseIndex,
        elapsedMs: 0,
      });
      stopAnimationLoop();
      markChanged();
    },
    [
      editingEnabled,
      markChanged,
      play.diagram.phases.length,
      safeActivePhaseIndex,
      stopAnimationLoop,
      setPlay,
    ]
  );

  const setTemplate = useCallback(
    (templateId: string) => {
      if (!editingEnabled) return;
      const template = getTemplateById(templateId);
      setPlay((prev) => ({
        ...prev,
        name: template.name,
        description: template.description,
        playType: template.playType,
        courtTemplate: template.courtTemplate,
        tagsInput: template.tags.join(', '),
        diagram: cloneDiagram(template.diagram),
      }));
      setActivePhaseIndex(0);
      setSelectedObjectId(null);
      setSelectedActionId(null);
      setTemplateToLoad('');
      setPlaybackState({
        isPlaying: false,
        phaseIndex: 0,
        elapsedMs: 0,
      });
      stopAnimationLoop();
      markChanged();
      showToast('Template loaded', `${template.name} has been applied to this play.`, 'info');
    },
    [editingEnabled, markChanged, showToast, stopAnimationLoop, setPlay]
  );

  const handleObjectDrag = useCallback(
    (objectId: string, stageX: number, stageY: number) => {
      if (!activePhase || !editingEnabled) return;
      const original = activePhase.objects.find((object) => object.id === objectId);
      if (!original) return;
      const isAtOriginalPosition = (point: { x: number; y: number }) =>
        Math.hypot(point.x - original.position.x, point.y - original.position.y) < 0.001;

      const position = {
        x: stageToNormalized(stageX, stageSize),
        y: stageToNormalized(stageY, stageSize),
      };

      const updated = activePhase.objects.map((object) =>
        object.id === objectId
          ? {
              ...object,
              position,
            }
          : object
      );

      updateActivePhase({
        ...activePhase,
        objects: updated,
        actions: activePhase.actions.map((action) => ({
          ...action,
          from: action.fromObjectId === objectId && isAtOriginalPosition(action.from) ? { ...position } : action.from,
          to: action.toObjectId === objectId && isAtOriginalPosition(action.to) ? { ...position } : action.to,
        })),
      });
    },
    [activePhase, editingEnabled, stageSize, updateActivePhase]
  );

  const handleActionDrag = useCallback(
    (actionId: string, key: 'from' | 'to', stageX: number, stageY: number) => {
      if (!activePhase || !editingEnabled) return;

      const position = {
        x: stageToNormalized(stageX, stageSize),
        y: stageToNormalized(stageY, stageSize),
      };
      const snapDistance = (28 / stageSize) * NORMALIZED_SIZE;

      const updated = activePhase.actions.map((action) => {
        if (action.id !== actionId) return action;
        const canAttach = key === 'from' || action.type === 'pass' || action.type === 'handoff';
        const otherObjectId = key === 'from' ? action.toObjectId : action.fromObjectId;
        let nearest: PlayObject | undefined;
        let nearestDistance = snapDistance;
        if (canAttach) {
          for (const object of activePhase.objects) {
            if (!isPlayerObjectType(object.type) || object.id === otherObjectId) continue;
            const distance = Math.hypot(
              object.position.x - position.x,
              object.position.y - position.y
            );
            if (distance <= nearestDistance) {
              nearest = object;
              nearestDistance = distance;
            }
          }
        }
        return {
          ...action,
          [key]: nearest ? { ...nearest.position } : position,
          [key === 'from' ? 'fromObjectId' : 'toObjectId']: nearest?.id,
        };
      });

      updateActivePhase({
        ...activePhase,
        actions: updated,
      });
    },
    [activePhase, editingEnabled, stageSize, updateActivePhase]
  );

  const updateSelectedObject = useCallback(
    (updates: Partial<PlayObject>) => {
      if (!activePhase || !selectedObjectId || !editingEnabled) return;

      updateActivePhase({
        ...activePhase,
        objects: activePhase.objects.map((object) =>
          object.id === selectedObjectId ? { ...object, ...updates } : object
        ),
      });
    },
    [activePhase, selectedObjectId, editingEnabled, updateActivePhase]
  );

  const updateSelectedAction = useCallback(
    (updates: Partial<PlayAction>) => {
      if (!activePhase || !selectedActionId || !editingEnabled) return;

      const target = activePhase.objects.find((object) => object.id === updates.toObjectId);

      updateActivePhase({
        ...activePhase,
        actions: activePhase.actions.map((action) =>
          action.id === selectedActionId
            ? { ...action, ...updates, ...(target ? { to: { ...target.position } } : {}) }
            : action
        ),
      });
    },
    [activePhase, selectedActionId, editingEnabled, updateActivePhase]
  );

  const updateActionById = useCallback(
    (actionId: string, updates: Partial<PlayAction>) => {
      if (!activePhase || !editingEnabled) return;

      const target = activePhase.objects.find((object) => object.id === updates.toObjectId);

      updateActivePhase({
        ...activePhase,
        actions: activePhase.actions.map((action) =>
          action.id === actionId
            ? { ...action, ...updates, ...(target ? { to: { ...target.position } } : {}) }
            : action
        ),
      });
    },
    [activePhase, editingEnabled, updateActivePhase]
  );

  const updateActionAnimation = useCallback(
    (
      actionId: string,
      updates: Partial<PlayActionAnimation>
    ) => {
      if (!activePhase || !editingEnabled) return;

      updateActivePhase({
        ...activePhase,
        actions: activePhase.actions.map((action) => {
          if (action.id !== actionId) {
            return action;
          }

          const existing = ensureActionAnimation(action);
          return {
            ...action,
            animation: {
              ...existing,
              ...updates,
              durationMs: Math.max(
                120,
                Number((updates.durationMs ?? existing.durationMs)) || existing.durationMs
              ),
            },
          };
        }),
      });
    },
    [activePhase, editingEnabled, updateActivePhase]
  );

  const moveActionInTimeline = useCallback(
    (actionId: string, direction: -1 | 1) => {
      if (!activePhase || !editingEnabled) return;
      const currentIndex = activePhase.actions.findIndex((action) => action.id === actionId);
      if (currentIndex < 0) return;
      const nextIndex = currentIndex + direction;
      if (nextIndex < 0 || nextIndex >= activePhase.actions.length) return;

      const reordered = [...activePhase.actions];
      const [moved] = reordered.splice(currentIndex, 1);
      reordered.splice(nextIndex, 0, moved);

      updateActivePhase({
        ...activePhase,
        actions: reordered,
      });
    },
    [activePhase, editingEnabled, updateActivePhase]
  );

  const setPhaseBallOwner = useCallback(
    (value: string) => {
      if (!activePhase || !editingEnabled) return;

      let nextValue: string | null | undefined = undefined;
      if (value === '__none__') {
        nextValue = null;
      } else if (value !== '__carry__') {
        nextValue = value;
      }

      if (activePhase.ballOwnerObjectId === nextValue) return;
      updateActivePhase({
        ...activePhase,
        ballOwnerObjectId: nextValue,
      });
    },
    [activePhase, editingEnabled, updateActivePhase]
  );

  const handlePlayFullAnimation = useCallback(() => {
    if (play.diagram.phases.length <= 1) {
      showToast('Add more phases', 'Create at least two phases to run full animation.', 'warning');
      return;
    }
    startPlayback(0);
  }, [play.diagram.phases.length, showToast, startPlayback]);

  const dropBallOnPlayer = useCallback((x: number, y: number) => {
    if (!activePhase || !editingEnabled) return;
    let receiver: PlayObject | undefined;
    let nearest = Infinity;
    for (const player of activePhase.objects) {
      if (!isPlayerObjectType(player.type)) continue;
      const distance = Math.hypot(
        x - normalizedToStage(player.position.x, stageSize),
        y - normalizedToStage(player.position.y, stageSize)
      );
      if (distance <= (player.size || 20) + 12 && distance < nearest) {
        receiver = player;
        nearest = distance;
      }
    }
    if (receiver && receiver.id !== currentBallOwnerObjectId) {
      setPhaseBallOwner(receiver.id);
      setSelectedActionId(null);
      setSelectedObjectId(receiver.id);
    }
  }, [activePhase, currentBallOwnerObjectId, editingEnabled, setPhaseBallOwner, stageSize]);

  const save = useCallback(async () => {
    if (saveInFlightRef.current || isPlayLoading || loadError || !canEdit || isMobile) return;
    if (!play.name.trim()) {
      showToast('Play name required', 'Add a name before saving this play.', 'warning');
      return;
    }

    const validateResult = validateBasketballPlayDocument(play.diagram);
    if (!validateResult.valid) {
      showToast('Diagram is invalid', validateResult.error, 'error');
      return;
    }

    saveInFlightRef.current = true;
    setIsSaving(true);

    try {
      let thumbnailDataUrl = play.thumbnailDataUrl;
      try {
        if (play.courtTemplate === 'half_court') {
          thumbnailDataUrl =
            createPlayDiagramDataUrl({
              diagram: play.diagram,
              courtTemplate: play.courtTemplate,
              theme: editorTheme,
              phaseIndex: safeActivePhaseIndex,
              idPrefix: `play-thumb-${play.id || 'new'}-${safeActivePhaseIndex}-${editorTheme}`,
            }) || play.thumbnailDataUrl;
        } else {
          thumbnailDataUrl =
            stageRef.current?.toDataURL({ pixelRatio: 0.5, mimeType: 'image/png' }) ||
            play.thumbnailDataUrl;
        }
      } catch (error) {
        console.error('Unable to generate play thumbnail:', error);
        showToast('Preview image unavailable', 'Saved play without refreshing thumbnail image.', 'warning');
      }

      if (play.id) {
        const nextVersion = hasUnsavedChanges ? play.version + 1 : play.version;
        const result = await updatePlay(play.id, {
          name: play.name.trim(),
          description: play.description.trim() || null,
          play_type: play.playType,
          court_template: play.courtTemplate,
          tags: allTags,
          diagram: play.diagram,
          thumbnail_data_url: thumbnailDataUrl,
          version: nextVersion,
        });

        if (!result.success) {
          showToast('Save failed', result.error || 'Failed to save play', 'error');
          return;
        }

        recordSavedPlay((prev) => ({
          ...prev,
          version: nextVersion,
          thumbnailDataUrl,
        }));
        setHasUnsavedChanges(false);
        showToast('Play saved', 'Your updates are now available in the play library.', 'success');
        return;
      }

      const result = await createPlay({
        name: play.name.trim(),
        description: play.description.trim() || undefined,
        play_type: play.playType,
        court_template: play.courtTemplate,
        tags: allTags,
        diagram: play.diagram,
        thumbnail_data_url: thumbnailDataUrl,
        version: 1,
      });

      if (!result.success || !result.play) {
        showToast('Create failed', result.error || 'Failed to create play', 'error');
        return;
      }

      const createdPlay = result.play;
      recordSavedPlay((prev) => ({
        ...prev,
        id: createdPlay.id,
        version: createdPlay.version,
        thumbnailDataUrl,
      }));
      setHasUnsavedChanges(false);
      showToast('Play created', 'Opening your new play.', 'success');
      router.replace(`/dashboard/plays/${result.play.id}`);
    } catch (error) {
      console.error('Unexpected error saving play:', error);
      showToast(
        play.id ? 'Save failed' : 'Create failed',
        error instanceof Error ? error.message : 'Unable to save this play.',
        'error'
      );
    } finally {
      saveInFlightRef.current = false;
      setIsSaving(false);
    }
  }, [
    play,
    canEdit,
    isMobile,
    isPlayLoading,
    loadError,
    updatePlay,
    createPlay,
    hasUnsavedChanges,
    allTags,
    editorTheme,
    router,
    safeActivePhaseIndex,
    showToast,
    recordSavedPlay,
  ]);

  const exportDiagram = useCallback(() => {
    try {
      const dataUrl =
        play.courtTemplate === 'half_court'
          ? createPlayDiagramDataUrl({
              diagram: play.diagram,
              courtTemplate: play.courtTemplate,
              theme: editorTheme,
              phaseIndex: displayPhaseIndex,
              idPrefix: `play-export-${play.id || 'new'}-${displayPhaseIndex}-${editorTheme}`,
            })
          : stageRef.current?.toDataURL({
              pixelRatio: 2,
              mimeType: 'image/png',
            });

      if (!dataUrl) {
        showToast('Export unavailable', 'Could not generate an export image.', 'warning');
        return;
      }

      const link = document.createElement('a');
      link.href = dataUrl;
      link.download = `${(play.name || 'play-diagram').trim().replace(/\s+/g, '-').toLowerCase()}.png`;
      link.click();
    } catch (error) {
      console.error('Unable to export play diagram:', error);
      showToast('Export failed', 'Unable to download the current diagram.', 'error');
    }
  }, [displayPhaseIndex, editorTheme, play.courtTemplate, play.diagram, play.id, play.name, showToast]);

  if (loadError) {
    return (
      <div role="alert" className="bg-white rounded-lg border border-red-200 p-6 text-red-700">
        {loadError}
      </div>
    );
  }

  if (isPlayLoading) {
    return <div role="status" className="p-8 text-center">Loading play…</div>;
  }

  if (!activePhase) {
    return null;
  }

  return (
    <ToastProvider>
      <div
        className="space-y-4 rounded-[28px] p-4 md:p-5"
        style={{ backgroundColor: themeChrome.shellBg }}
      >
      <div
        className="lg:sticky lg:top-0 z-20 rounded-[22px] border px-5 py-4"
        style={{
          backgroundColor: themeChrome.panelBg,
          borderColor: themeChrome.borderColor,
          color: themeChrome.panelInk,
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex min-w-0 items-center gap-4">
            <button
              type="button"
              onClick={() => router.push('/dashboard/plays')}
              className="rounded-lg border px-3 py-2 text-sm font-medium transition-colors hover:bg-white/5"
              style={{
                borderColor: themeChrome.borderColor,
                color: themeChrome.panelInk,
              }}
            >
              ← Plays
            </button>
            <div className="min-w-0">
              <h1
                className="truncate text-xl font-bold tracking-[-0.02em]"
                style={{ color: themeChrome.panelInk }}
              >
                {play.name || (play.id ? 'Untitled play' : 'New play')}
              </h1>
              <p className="text-xs" style={{ color: themeChrome.subtleInk }}>
                {play.playType} ·{' '}
                {play.courtTemplate === 'half_court'
                  ? 'Half court'
                  : play.courtTemplate === 'full_court_vertical'
                  ? 'Full court vertical'
                  : 'Full court horizontal'}{' '}
                · v{play.version} · {hasUnsavedChanges ? 'Unsaved changes' : play.id ? 'All changes saved' : 'Not saved yet'}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {!isWatching && <>
            <button type="button" onClick={() => restoreEdit('undo')} disabled={!editingEnabled || !canUndo}
              aria-label="Undo last edit" title="Undo (Ctrl/Cmd+Z)"
              className="rounded-lg border px-3 py-2 text-sm disabled:opacity-40"
              style={{ borderColor: themeChrome.borderColor, color: themeChrome.panelInk }}>Undo</button>
            <button type="button" onClick={() => restoreEdit('redo')} disabled={!editingEnabled || !canRedo}
              aria-label="Redo last edit" title="Redo (Ctrl/Cmd+Shift+Z)"
              className="rounded-lg border px-3 py-2 text-sm disabled:opacity-40"
              style={{ borderColor: themeChrome.borderColor, color: themeChrome.panelInk }}>Redo</button>
            </>}
            <div
              className={`${isWatching ? 'hidden lg:flex' : 'flex'} items-center gap-1 rounded-[10px] p-[3px]`}
              style={{ backgroundColor: themeChrome.chipBg }}
            >
              {PLAY_EDITOR_THEME_OPTIONS.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => setEditorTheme(option.value)}
                  className="rounded-[7px] px-3 py-1.5 text-xs font-semibold transition-colors"
                  style={{
                    backgroundColor:
                      option.value === editorTheme ? '#14b8a6' : 'transparent',
                    color:
                      option.value === editorTheme
                        ? '#ffffff'
                        : themeChrome.panelInk,
                  }}
                >
                  {option.label}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={exportDiagram}
              className={`${isWatching ? 'hidden lg:inline-flex' : ''} rounded-lg border px-3 py-2 text-sm font-semibold transition-colors hover:bg-white/5`}
              style={{
                borderColor: themeChrome.borderColor,
                color: themeChrome.panelInk,
              }}
            >
              Export image
            </button>
            <button type="button"
              onClick={isWatching ? togglePlayback : handlePlayFullAnimation}
              disabled={!canAnimate || isSaving}
              className="rounded-lg bg-teal-700 px-4 py-2 text-sm font-semibold text-white hover:bg-teal-800 disabled:opacity-40">
              {playbackState.isPlaying ? 'Pause animation' : isWatching && playbackState.elapsedMs > 0 ? 'Resume animation' : 'Play animation'}
            </button>
            {!isWatching && <button
              type="button"
              onClick={save}
              disabled={isSaving || isLoading || !canEdit || isMobile}
              aria-busy={isSaving || isLoading}
              className="rounded-lg bg-navy px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-navy-light disabled:opacity-50"
            >
              {isSaving ? 'Saving...' : play.id ? 'Save play' : 'Create play'}
            </button>}
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3" style={{ color: themeChrome.panelInk }}>
        <div role="group" aria-label="Play editor mode" className="inline-flex gap-1 rounded-xl p-1"
          style={{ backgroundColor: themeChrome.panelBg }}>
          <button type="button" aria-pressed={!isWatching} disabled={isSaving}
            onClick={() => { jumpToPhase(safeActivePhaseIndex); setEditorMode('edit'); }}
            className={`rounded-lg px-4 py-2 text-sm font-semibold ${!isWatching ? 'bg-navy text-white' : ''}`}>
            {canEdit && !isMobile ? 'Edit play' : 'Diagram'}
          </button>
          <button type="button" aria-pressed={isWatching} disabled={!canAnimate || isSaving}
            onClick={() => { if (!isWatching) { jumpToPhase(0); setEditorMode('watch'); } }}
            className={`rounded-lg px-4 py-2 text-sm font-semibold ${isWatching ? 'bg-teal-700 text-white' : ''}`}>
            Watch play
          </button>
        </div>
        <span role="status" aria-live="polite" className="text-sm">
          {isWatching ? `${playbackState.finished ? 'Finished' : playbackState.isPlaying ? 'Playing' : 'Paused'} · Phase ${displayPhaseIndex + 1} of ${play.diagram.phases.length}`
            : 'Select a player, add an action, then use Next phase to continue.'}
        </span>
      </div>

      {!isWatching && <>
      <details className="rounded-[18px] border"
        style={{ backgroundColor: themeChrome.panelBg, borderColor: themeChrome.borderColor, color: themeChrome.panelInk }}>
        <summary className="cursor-pointer px-4 py-3 text-sm font-semibold">Play details — name, tags & description</summary>
      <div
        className="grid grid-cols-1 gap-4 p-4 lg:grid-cols-4"
        style={{
          backgroundColor: themeChrome.panelBg,
          borderColor: themeChrome.borderColor,
        }}
      >
        <div className="space-y-2">
          <label className="text-xs font-medium uppercase tracking-wide" style={{ color: themeChrome.subtleInk }}>Name</label>
          <input
            value={play.name}
            onChange={(event) => {
              setPlay((prev) => ({ ...prev, name: event.target.value }));
              markChanged();
            }}
            disabled={!editingEnabled}
            className="w-full rounded-xl px-3 py-2 text-sm outline-none transition-colors"
            style={{
              border: `1px solid ${themeChrome.fieldBorder}`,
              backgroundColor: themeChrome.fieldBg,
              color: themeChrome.panelInk,
            }}
            placeholder="Trans Pin into Thumbs Side"
          />
        </div>
        <div className="space-y-2">
          <label className="text-xs font-medium uppercase tracking-wide" style={{ color: themeChrome.subtleInk }}>Play Type</label>
          <select
            value={play.playType}
            onChange={(event) => {
              setPlay((prev) => ({ ...prev, playType: event.target.value as PlayType }));
              markChanged();
            }}
            disabled={!editingEnabled}
            className="w-full rounded-xl px-3 py-2 text-sm outline-none"
            style={{
              border: `1px solid ${themeChrome.fieldBorder}`,
              backgroundColor: themeChrome.fieldBg,
              color: themeChrome.panelInk,
            }}
          >
            <option value="offense">Offense</option>
            <option value="defense">Defense</option>
            <option value="ato">ATO</option>
            <option value="baseline">Baseline</option>
            <option value="sideline">Sideline</option>
            <option value="special">Special</option>
          </select>
        </div>
        <div className="space-y-2">
          <label className="text-xs font-medium uppercase tracking-wide" style={{ color: themeChrome.subtleInk }}>Court Template</label>
          <select
            value={play.courtTemplate}
            onChange={(event) => {
              const value = event.target.value as CourtTemplate;
              setPlay((prev) => ({
                ...prev,
                courtTemplate: value,
                diagram: { ...prev.diagram, courtTemplate: value },
              }));
              markChanged();
            }}
            disabled={!editingEnabled}
            className="w-full rounded-xl px-3 py-2 text-sm outline-none"
            style={{
              border: `1px solid ${themeChrome.fieldBorder}`,
              backgroundColor: themeChrome.fieldBg,
              color: themeChrome.panelInk,
            }}
          >
            <option value="half_court">Half Court</option>
            <option value="full_court_vertical">Full Court Vertical</option>
            <option value="full_court_horizontal">Full Court Horizontal</option>
          </select>
        </div>
        <div className="space-y-2">
          <label className="text-xs font-medium uppercase tracking-wide" style={{ color: themeChrome.subtleInk }}>Tags</label>
          <input
            value={play.tagsInput}
            onChange={(event) => {
              setPlay((prev) => ({ ...prev, tagsInput: event.target.value }));
              markChanged();
            }}
            disabled={!editingEnabled}
            className="w-full rounded-xl px-3 py-2 text-sm outline-none"
            style={{
              border: `1px solid ${themeChrome.fieldBorder}`,
              backgroundColor: themeChrome.fieldBg,
              color: themeChrome.panelInk,
            }}
            placeholder="horns, ato"
          />
        </div>
        <div className="lg:col-span-4 space-y-2">
          <label className="text-xs font-medium uppercase tracking-wide" style={{ color: themeChrome.subtleInk }}>Description</label>
          <textarea
            value={play.description}
            onChange={(event) => {
              setPlay((prev) => ({ ...prev, description: event.target.value }));
              markChanged();
            }}
            disabled={!editingEnabled}
            rows={2}
            className="w-full resize-none rounded-xl px-3 py-2 text-sm outline-none"
            style={{
              border: `1px solid ${themeChrome.fieldBorder}`,
              backgroundColor: themeChrome.fieldBg,
              color: themeChrome.panelInk,
            }}
            placeholder="Quick coaching context for this set."
          />
        </div>
      </div>
      </details>
      </>}

      {readOnlyMessage && !isWatching && (
        <div className="bg-amber-50 border border-amber-200 rounded-lg px-4 py-3 text-sm text-amber-800">
          {readOnlyMessage}
        </div>
      )}

      <div className={`grid grid-cols-1 gap-4 ${isWatching ? 'lg:grid-cols-[220px_minmax(0,1fr)]' : 'xl:grid-cols-[240px_minmax(0,1fr)_270px]'}`}>
        <aside
          className={`min-w-0 space-y-3 rounded-[22px] border p-3 ${isWatching ? 'order-2 lg:order-none' : ''}`}
          style={{
            backgroundColor: themeChrome.panelBg,
            borderColor: themeChrome.borderColor,
          }}
        >
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold" style={{ color: themeChrome.panelInk }}>Phases</h2>
            <span className="text-xs" style={{ color: themeChrome.subtleInk }}>{play.diagram.phases.length}</span>
          </div>

          <div className={isWatching
            ? 'grid grid-flow-col auto-cols-[140px] gap-2 overflow-x-auto pb-1 lg:block lg:space-y-2 lg:max-h-[620px] lg:overflow-y-auto lg:pr-1'
            : 'space-y-2 max-h-[620px] overflow-y-auto pr-1'}>
            {play.diagram.phases.map((phase, index) => (
              <div
                key={phase.id}
                className="rounded-xl border p-2"
                style={{
                  borderColor:
                    index === safeActivePhaseIndex ? '#14b8a6' : themeChrome.borderColor,
                  backgroundColor:
                    index === safeActivePhaseIndex
                      ? themeChrome.isDark
                        ? 'rgba(20,184,166,0.18)'
                        : 'rgba(20,184,166,0.08)'
                      : themeChrome.fieldBg,
                }}
              >
                <button
                  onClick={() => jumpToPhase(index, playbackState.isPlaying)}
                  aria-label={`Open phase ${index + 1}: ${phase.name}`}
                  aria-current={index === safeActivePhaseIndex ? 'step' : undefined}
                  className="w-full text-left"
                >
                  <div className="mb-2 aspect-[5/4] overflow-hidden rounded-lg">
                    <PlayDiagramPreview diagram={play.diagram} courtTemplate={play.courtTemplate}
                      theme={editorTheme} phaseIndex={index} alt={`Diagram for ${phase.name}`} />
                  </div>
                  <div className="mb-1 text-xs" style={{ color: themeChrome.subtleInk }}>Phase {index + 1}</div>
                </button>
                {editingEnabled ? (
                  <input
                    value={phase.name}
                    aria-label={`Phase ${index + 1} name`}
                    title={phase.name}
                    onChange={(event) => updatePhaseName(index, event.target.value)}
                    className="w-full rounded-lg px-2 py-1 text-sm outline-none"
                    style={{
                      border: `1px solid ${themeChrome.fieldBorder}`,
                      backgroundColor: themeChrome.panelBg,
                      color: themeChrome.panelInk,
                    }}
                  />
                ) : (
                  <p className="text-sm font-medium" style={{ color: themeChrome.panelInk }}>{phase.name}</p>
                )}
                {editingEnabled && index === safeActivePhaseIndex && play.diagram.phases.length > 1 && (
                  <button
                    onClick={() => removePhase(index)}
                    className="mt-2 text-xs text-red-600 hover:underline"
                  >
                    Delete phase
                  </button>
                )}
              </div>
            ))}
          </div>

          {!isWatching && <>
          <div className="grid grid-cols-3 gap-2 pt-2 border-t border-gray-200">
            <button
              onClick={() => duplicatePhase(true)}
              disabled={!editingEnabled}
              className="rounded-lg px-2 py-1.5 text-xs disabled:opacity-50"
              style={{
                border: `1px solid ${themeChrome.fieldBorder}`,
                backgroundColor: themeChrome.fieldBg,
                color: themeChrome.panelInk,
              }}
              title="Carry forward objects, clear actions"
            >
              Next phase
            </button>
            <button
              onClick={() => duplicatePhase(false)}
              disabled={!editingEnabled}
              className="rounded-lg px-2 py-1.5 text-xs disabled:opacity-50"
              style={{
                border: `1px solid ${themeChrome.fieldBorder}`,
                backgroundColor: themeChrome.fieldBg,
                color: themeChrome.panelInk,
              }}
            >
              Clone phase
            </button>
            <button
              onClick={addEmptyPhase}
              disabled={!editingEnabled}
              className="rounded-lg px-2 py-1.5 text-xs disabled:opacity-50"
              style={{
                border: `1px solid ${themeChrome.fieldBorder}`,
                backgroundColor: themeChrome.fieldBg,
                color: themeChrome.panelInk,
              }}
            >
              Empty
            </button>
          </div>

          <div className="pt-2 border-t border-gray-200 space-y-2">
            <label className="text-xs font-medium uppercase tracking-wide" style={{ color: themeChrome.subtleInk }}>Load Core Template</label>
            <select
              disabled={!editingEnabled}
              value={templateToLoad}
              onChange={(event) => {
                const value = event.target.value;
                if (!value) return;
                setTemplate(value);
              }}
              className="w-full rounded-lg px-2 py-1.5 text-sm outline-none"
              style={{
                border: `1px solid ${themeChrome.fieldBorder}`,
                backgroundColor: themeChrome.fieldBg,
                color: themeChrome.panelInk,
              }}
            >
              <option value="">Choose template...</option>
              {CORE_PLAY_TEMPLATES.map((template) => (
                <option key={template.id} value={template.id}>
                  {template.name}
                </option>
              ))}
            </select>
          </div>
          </>}
        </aside>

        <div
          className="min-w-0 rounded-[22px] border p-3"
          style={{
            background: themeChrome.centerBg,
            borderColor: themeChrome.borderColor,
          }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
            <div className="text-xs" style={{ color: themeChrome.subtleInk }}>
              {editingEnabled
                ? 'Drag the ball to give a player possession. Drag the green pass handle to change the receiver.'
                : isPlaybackPreviewing
                ? 'Playback preview mode'
                : 'Read-only preview mode'}
            </div>
            <div className="flex items-center gap-2 text-[11px]" style={{ color: themeChrome.subtleInk }}>
              <span
                className="rounded-full px-2 py-0.5"
                style={{
                  backgroundColor: themeChrome.panelBg,
                  border: `1px solid ${themeChrome.fieldBorder}`,
                }}
              >
                Phase {displayPhaseIndex + 1}
              </span>
              {editingEnabled && (
                <span
                  className="rounded-full px-2 py-0.5"
                  style={{
                    backgroundColor: themeChrome.panelBg,
                    border: `1px solid ${themeChrome.fieldBorder}`,
                  }}
                >
                  Delete/Backspace removes selection
                </span>
              )}
            </div>
          </div>

          <div className="mb-3 flex flex-wrap items-center gap-x-5 gap-y-1 text-xs" style={{ color: themeChrome.panelInk }}>
            <span className="inline-flex items-center gap-2"><span aria-hidden="true" className="w-8 border-t-[3px] border-dashed border-[#5eead4]" />Pass — dashed green</span>
            <span className="inline-flex items-center gap-2"><span aria-hidden="true" className="w-8 border-t-[3px] border-[#fbbf24]" />Cut — yellow, without the ball</span>
            <span className="inline-flex items-center gap-2"><span aria-hidden="true" className="text-lg leading-none text-[#5eead4]">∿</span>Dribble — wavy green</span>
          </div>

          <div className="flex flex-wrap items-center gap-2 mb-3">
            <button
              onClick={() => jumpToPhase(0, playbackState.isPlaying)}
              disabled={!canAnimate || (isFirstPhase && !isPlaybackPreviewing)}
              title="Return to the start of phase 1"
              className="rounded-lg px-2.5 py-1.5 text-xs disabled:opacity-50"
              style={{
                border: `1px solid ${themeChrome.fieldBorder}`,
                backgroundColor: themeChrome.panelBg,
                color: themeChrome.panelInk,
              }}
            >
              Restart
            </button>
            <button
              onClick={() => jumpToPhase(navigationPhaseIndex - 1, playbackState.isPlaying)}
              disabled={isFirstPhase}
              title="Go to the start of the previous phase"
              className="rounded-lg px-2 py-1.5 text-xs disabled:opacity-50"
              style={{
                border: `1px solid ${themeChrome.fieldBorder}`,
                backgroundColor: themeChrome.panelBg,
                color: themeChrome.panelInk,
              }}
            >
              Prev
            </button>
            <button
              onClick={() => jumpToPhase(navigationPhaseIndex + 1, playbackState.isPlaying)}
              disabled={isLastPhase}
              title="Go to the start of the next phase"
              className="rounded-lg px-2 py-1.5 text-xs disabled:opacity-50"
              style={{
                border: `1px solid ${themeChrome.fieldBorder}`,
                backgroundColor: themeChrome.panelBg,
                color: themeChrome.panelInk,
              }}
            >
              Next
            </button>
            <div className="flex items-center gap-1.5 ml-auto">
              <label className="text-[11px] uppercase tracking-wide" style={{ color: themeChrome.subtleInk }}>Speed</label>
              <select
                value={playbackSpeed}
                onChange={(event) =>
                  setPlaybackSpeed(
                    Number(event.target.value) as (typeof PLAYBACK_SPEED_OPTIONS)[number]
                  )
                }
                className="rounded-lg px-2 py-1 text-xs outline-none"
                style={{
                  border: `1px solid ${themeChrome.fieldBorder}`,
                  backgroundColor: themeChrome.panelBg,
                  color: themeChrome.panelInk,
                }}
              >
                {PLAYBACK_SPEED_OPTIONS.map((speed) => (
                  <option key={speed} value={speed}>
                    {speed}x
                  </option>
                ))}
              </select>
            </div>
          </div>

          {isWatching && (
            <div className="mb-3 space-y-1">
              <div className="flex justify-between gap-2 text-xs" style={{ color: themeChrome.panelInk }}>
                <label htmlFor="animation-timeline">Animation timeline</label>
                <span className="tabular-nums">{formatPlaybackTime(playbackPositionMs)} / {formatPlaybackTime(totalPlaybackMs)}</span>
              </div>
              <input id="animation-timeline" type="range" min={0} max={Math.ceil(totalPlaybackMs)} step={1}
                value={Math.round(playbackPositionMs)}
                aria-valuetext={`${(playbackPositionMs / 1000).toFixed(1)} of ${(totalPlaybackMs / 1000).toFixed(1)} seconds, phase ${displayPhaseIndex + 1}`}
                onChange={event => seekPlayback(Number(event.target.value))}
                className="block h-6 w-full cursor-ew-resize accent-teal-600"
              />
            </div>
          )}

          <div ref={courtContainerRef} className="flex min-w-0 items-center justify-center">
            <div
              className="overflow-hidden rounded-[18px]"
              style={{ boxShadow: themeChrome.courtShadow }}
            >
            <Stage
              width={stageSize}
              height={stageSize}
              ref={stageRef}
              className="rounded-[18px]"
              onMouseDown={() => {
                if (!editingEnabled) return;
                setSelectedObjectId(null);
                setSelectedActionId(null);
              }}
            >
              <Layer>
                {courtImage ? (
                  <KonvaImage
                    image={courtImage}
                    x={0}
                    y={0}
                    width={stageSize}
                    height={stageSize}
                    listening={false}
                  />
                ) : (
                  <>
                    <Rect x={0} y={0} width={stageSize} height={stageSize} fill={themeChrome.isDark ? '#0f1f33' : '#dfb981'} />
                    <Rect
                      x={0}
                      y={0}
                      width={stageSize}
                      height={stageSize}
                      fillLinearGradientStartPoint={{ x: 0, y: 0 }}
                      fillLinearGradientEndPoint={{ x: 0, y: stageSize }}
                      fillLinearGradientColorStops={[0, 'rgba(255,255,255,0.12)', 1, 'rgba(102,68,32,0.12)']}
                    />
                    <Text
                      x={stageSize * 0.3}
                      y={stageSize * 0.48}
                      text={courtImageStatus === 'error' ? 'Court Template Unavailable' : 'Loading Court Template...'}
                      fontSize={stageSize * 0.03}
                      fill={themeChrome.isDark ? 'rgba(226,232,240,0.85)' : 'rgba(255, 249, 235, 0.8)'}
                      listening={false}
                    />
                  </>
                )}
              </Layer>

              <Layer>
                {displayPhase.actions.map((action) => {
                  const preview = editingEnabled && actionDragPreview?.actionId === action.id ? actionDragPreview : null;
                  const from = preview?.key === 'from' ? preview.position : action.from;
                  const to = preview?.key === 'to' ? preview.position : action.to;
                  const fromX = normalizedToStage(from.x, stageSize);
                  const fromY = normalizedToStage(from.y, stageSize);
                  const toX = normalizedToStage(to.x, stageSize);
                  const toY = normalizedToStage(to.y, stageSize);
                  const selected = selectedActionId === action.id;
                  const style = getActionVisualStyle(action.type, selected);
                  const fromPoint = { x: fromX, y: fromY };
                  const toPoint = { x: toX, y: toY };
                  const pathPoints =
                    style.mode === 'wavy_arrow'
                      ? buildWavyArrowPoints(fromPoint, toPoint)
                      : buildStraightPoints(fromPoint, toPoint);
                  const screenCapPoints = buildScreenTCapPoints(fromPoint, toPoint);

                  return (
                    <Fragment key={action.id}>
                      {style.mode === 'screen' ? (
                        <>
                          <Line
                            points={pathPoints}
                            hitStrokeWidth={18}
                            stroke={style.stroke}
                            strokeWidth={style.strokeWidth}
                            lineCap="round"
                            lineJoin="round"
                            onClick={(event) => {
                              event.cancelBubble = true;
                              setSelectedActionId(action.id);
                              setSelectedObjectId(null);
                              setSelectedActionType(action.type);
                            }}
                          />
                          <Line
                            points={screenCapPoints}
                            hitStrokeWidth={18}
                            stroke={style.stroke}
                            strokeWidth={style.strokeWidth}
                            lineCap="round"
                            lineJoin="round"
                            onClick={(event) => {
                              event.cancelBubble = true;
                              setSelectedActionId(action.id);
                              setSelectedObjectId(null);
                              setSelectedActionType(action.type);
                            }}
                          />
                        </>
                      ) : (
                        <Arrow
                          name={`action-${action.id}`}
                          points={pathPoints}
                          hitStrokeWidth={18}
                          stroke={style.stroke}
                          fill={style.fill}
                          strokeWidth={style.strokeWidth}
                          pointerLength={style.pointerLength}
                          pointerWidth={style.pointerWidth}
                          dash={style.dash}
                          lineCap="round"
                          lineJoin="round"
                          onClick={(event) => {
                            event.cancelBubble = true;
                            setSelectedActionId(action.id);
                            setSelectedObjectId(null);
                            setSelectedActionType(action.type);
                          }}
                        />
                      )}
                    </Fragment>
                  );
                })}

              {displayPhase.objects.map((object) => {
                if (isWatching && object.type === 'ball') return null;
                const displayPosition = displayPositions[object.id] || object.position;
                const x = normalizedToStage(displayPosition.x, stageSize);
                const y = normalizedToStage(displayPosition.y, stageSize);
                const selected = selectedObjectId === object.id;

                if (object.type === 'shape_rect') {
                  const width = object.width || 110;
                  const height = object.height || 70;
                  return (
                    <Rect
                      key={object.id}
                      x={x - width / 2}
                      y={y - height / 2}
                      width={width}
                      height={height}
                      stroke={selected ? '#2563eb' : themeChrome.panelInk}
                      strokeWidth={selected ? 3 : 2}
                      fillEnabled={false}
                      draggable={editingEnabled}
                      onDragEnd={(event) => handleObjectDrag(object.id, event.target.x() + width / 2, event.target.y() + height / 2)}
                      onClick={(event) => {
                        event.cancelBubble = true;
                        setSelectedObjectId(object.id);
                        setSelectedActionId(null);
                      }}
                    />
                  );
                }

                if (object.type === 'shape_circle') {
                  return (
                    <Circle
                      key={object.id}
                      x={x}
                      y={y}
                      radius={object.size || 42}
                      stroke={selected ? '#2563eb' : themeChrome.panelInk}
                      strokeWidth={selected ? 3 : 2}
                      fillEnabled={false}
                      draggable={editingEnabled}
                      onDragEnd={(event) => handleObjectDrag(object.id, event.target.x(), event.target.y())}
                      onClick={(event) => {
                        event.cancelBubble = true;
                        setSelectedObjectId(object.id);
                        setSelectedActionId(null);
                      }}
                    />
                  );
                }

                if (object.type === 'cone') {
                  const size = object.size || 18;
                  return (
                    <Line
                      key={object.id}
                      points={[x, y - size, x - size, y + size, x + size, y + size]}
                      closed
                      stroke={selected ? '#2563eb' : '#7c2d12'}
                      fill="#eab308"
                      strokeWidth={2}
                      draggable={editingEnabled}
                      onDragEnd={(event) => handleObjectDrag(object.id, event.target.x(), event.target.y())}
                      onClick={(event) => {
                        event.cancelBubble = true;
                        setSelectedObjectId(object.id);
                        setSelectedActionId(null);
                      }}
                    />
                  );
                }

                if (object.type === 'text') {
                  return (
                    <Text
                      key={object.id}
                      x={x}
                      y={y}
                      text={object.label || 'TEXT'}
                      fontSize={18}
                      fontStyle={selected ? 'bold' : 'normal'}
                      fill={editorTheme === 'hardwood' ? '#111827' : '#f8fafc'}
                      draggable={editingEnabled}
                      onDragEnd={(event) => handleObjectDrag(object.id, event.target.x(), event.target.y())}
                      onClick={(event) => {
                        event.cancelBubble = true;
                        setSelectedObjectId(object.id);
                        setSelectedActionId(null);
                      }}
                    />
                  );
                }

                const radius = object.size || 20;
                const isOffense = object.type === 'offense_player';
                const isDefense = object.type === 'defense_player';
                const isBall = object.type === 'ball';
                const isBallOwner =
                  currentBallOwnerObjectId === object.id &&
                  (isOffense || isDefense);
                const displayLabel = getPlayerTokenLabel(object);
                const tokenAppearance = getPlayerTokenAppearance(editorTheme, object.type);
                const tokenStroke = tokenAppearance.stroke;
                const tokenFill = tokenAppearance.fill;
                const labelColor = tokenAppearance.labelColor;
                const labelSize = isBall ? Math.max(10, Math.round(radius * 0.62)) : Math.max(12, Math.round(radius * 0.75));

                return (
                  <Group key={object.id} name={`token-${object.id}`} x={x} y={y}
                    draggable={editingEnabled}
                    onDragMove={event => {
                      if (isBallOwner) possessionBallRef.current?.position({
                        x: event.target.x() + ballOffset,
                        y: event.target.y() + ballOffset,
                      });
                    }}
                    onDragEnd={event => handleObjectDrag(object.id, event.target.x(), event.target.y())}
                    onClick={event => {
                      event.cancelBubble = true;
                      if (!editingEnabled) return;
                      setSelectedObjectId(object.id);
                      setSelectedActionId(null);
                    }}
                  >
                    {isBallOwner && (
                      <Circle
                        radius={radius + 12}
                        stroke="#f59e0b"
                        strokeWidth={3}
                        dash={[5, 4]}
                        listening={false}
                      />
                    )}
                    {selected && (
                      <Circle
                        radius={radius + 6}
                        stroke="#2563eb"
                        strokeWidth={2}
                        fill="rgba(37, 99, 235, 0.16)"
                        listening={false}
                      />
                    )}
                    {tokenAppearance.haloFill && (
                      <Circle
                        radius={30}
                        fill={tokenAppearance.haloFill}
                        listening={false}
                      />
                    )}
                    <Circle
                      radius={radius}
                      fill={tokenFill}
                      stroke={tokenStroke}
                      strokeWidth={tokenAppearance.strokeWidth || (isDefense ? 2.5 : 3)}
                      shadowColor="rgba(15, 23, 42, 0.22)"
                      shadowBlur={5}
                      shadowOffsetY={1}
                    />
                    {(isOffense || isDefense) && (
                      <Circle
                        radius={Math.max(5, radius - 4)}
                        stroke={
                          tokenAppearance.innerStroke ||
                          (isDefense ? 'rgba(185, 28, 28, 0.32)' : 'rgba(15, 23, 42, 0.22)')
                        }
                        strokeWidth={1.5}
                        listening={false}
                      />
                    )}
                    {isBall && (
                      <>
                        <Line
                          points={[-radius * 0.65, 0, radius * 0.65, 0]}
                          stroke={tokenAppearance.lineAccent || 'rgba(124, 45, 18, 0.75)'}
                          strokeWidth={1.6}
                          listening={false}
                        />
                        <Line
                          points={[0, -radius * 0.65, 0, radius * 0.65]}
                          stroke={tokenAppearance.lineAccent || 'rgba(124, 45, 18, 0.75)'}
                          strokeWidth={1.6}
                          listening={false}
                        />
                      </>
                    )}
                    {displayLabel && (
                      <Text
                        x={-radius}
                        y={-radius}
                        width={radius * 2}
                        height={radius * 2}
                        align="center"
                        verticalAlign="middle"
                        text={displayLabel}
                        fontSize={labelSize}
                        fontStyle="bold"
                        fill={labelColor}
                        listening={false}
                      />
                    )}
                  </Group>
                );
              })}
              {ballPosition && (isWatching || !displayPhase.objects.some(object => object.type === 'ball')) && (
                <Group ref={possessionBallRef} name="possession-ball" x={ballX} y={ballY}
                  draggable={editingEnabled} listening={editingEnabled}
                  onMouseDown={event => { event.cancelBubble = true; }}
                  onTouchStart={event => { event.cancelBubble = true; }}
                  onDragEnd={event => {
                    const { x, y } = event.target.position();
                    event.target.position({ x: ballX, y: ballY });
                    dropBallOnPlayer(x, y);
                  }}
                  onMouseEnter={event => { const container = event.target.getStage()?.container(); if (container) container.style.cursor = 'grab'; }}
                  onMouseLeave={event => { const container = event.target.getStage()?.container(); if (container) container.style.cursor = ''; }}
                >
                  <Circle name="playback-ball" radius={9} fill="#f97316" stroke="#7c2d12" strokeWidth={1.5} />
                  <Line points={[-7, 0, 7, 0]} stroke="#7c2d12" strokeWidth={1} listening={false} />
                </Group>
              )}
              </Layer>
              {editingEnabled && <Layer name="action-handles">
                {activePhase.actions.flatMap((action) => (['from', 'to'] as const).map((key) => {
                  const selected = selectedActionId === action.id;
                  if (!selected && !(action.type === 'pass' && key === 'to')) return null;
                  const dragging = actionDragPreview?.actionId === action.id && actionDragPreview.key === key;
                  const point = dragging ? actionDragPreview.position : action[key];
                  const other = action[key === 'from' ? 'to' : 'from'];
                  const attachedId = key === 'from' ? action.fromObjectId : action.toObjectId;
                  const attached = activePhase.objects.find(object => object.id === attachedId);
                  let x = normalizedToStage(point.x, stageSize);
                  let y = normalizedToStage(point.y, stageSize);
                  if (attached && !dragging) {
                    // Keep the grip outside the player so either can be dragged directly.
                    const dx = normalizedToStage(other.x - point.x, stageSize);
                    const dy = normalizedToStage(other.y - point.y, stageSize);
                    const distance = Math.hypot(dx, dy);
                    const offset = Math.min((attached.size || 20) + 12, distance / 3);
                    if (distance > 0) { x += dx / distance * offset; y += dy / distance * offset; }
                  }
                  const style = getActionVisualStyle(action.type, selected);
                  return <Circle key={`${action.id}-${key}`} name={`action-handle-${action.id}-${key}`}
                    x={x} y={y} radius={8} hitStrokeWidth={18}
                    fill={key === 'to' ? style.fill : '#ffffff'} stroke={key === 'to' ? '#ffffff' : style.stroke} strokeWidth={2}
                    shadowColor="rgba(15,23,42,0.3)" shadowBlur={4} draggable
                    onMouseDown={event => { event.cancelBubble = true; }}
                    onTouchStart={event => { event.cancelBubble = true; }}
                    onClick={event => { event.cancelBubble = true; setSelectedActionId(action.id); setSelectedObjectId(null); setSelectedActionType(action.type); }}
                    onDragStart={event => { event.cancelBubble = true; setSelectedActionId(action.id); setSelectedObjectId(null); setSelectedActionType(action.type); }}
                    onDragMove={event => setActionDragPreview({ actionId: action.id, key, position: {
                      x: stageToNormalized(event.target.x(), stageSize), y: stageToNormalized(event.target.y(), stageSize),
                    } })}
                    onDragEnd={event => { handleActionDrag(action.id, key, event.target.x(), event.target.y()); setActionDragPreview(null); }}
                    onMouseEnter={event => { const container = event.target.getStage()?.container(); if (container) container.style.cursor = 'grab'; }}
                    onMouseLeave={event => { const container = event.target.getStage()?.container(); if (container) container.style.cursor = ''; }}
                  />;
                }))}
              </Layer>}
            </Stage>
            </div>
          </div>

          <div className="mt-3 space-y-1 rounded-xl border p-3"
            style={{ borderColor: themeChrome.fieldBorder, color: themeChrome.panelInk }}>
            <label htmlFor="phase-coaching-notes" className="text-sm font-semibold">{activePhase.name} — coaching notes</label>
            <textarea id="phase-coaching-notes" aria-label="Phase coaching notes" value={activePhase.notes || ''}
              disabled={!editingEnabled} rows={3}
              onChange={(event) => updateActivePhase({ ...activePhase, notes: event.target.value })}
              placeholder="Describe the pass, screen, timing and defensive read for this phase."
              className="w-full rounded-lg border p-2 text-sm disabled:opacity-80"
              style={{ backgroundColor: themeChrome.fieldBg, borderColor: themeChrome.fieldBorder, color: themeChrome.panelInk }} />
          </div>

          {!isMobile && !isWatching && (
            <div
              className="mt-3 space-y-3 rounded-[18px] border p-3"
              style={{
                backgroundColor: themeChrome.panelBg,
                borderColor: themeChrome.borderColor,
              }}
            >
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold" style={{ color: themeChrome.panelInk }}>
                  Animation Timeline (Phase {safeActivePhaseIndex + 1})
                </h3>
                <div className="flex items-center gap-2">
                  {phaseWarnings.length > 0 && (
                    <span className="text-[11px] px-2 py-0.5 rounded bg-orange-100 text-orange-700">
                      {phaseWarnings.length} warning{phaseWarnings.length > 1 ? 's' : ''}
                    </span>
                  )}
                  <span className="text-[11px]" style={{ color: themeChrome.subtleInk }}>
                    Legacy default: After Previous
                  </span>
                </div>
              </div>

              {activePhase.actions.length === 0 ? (
                <div className="py-1 text-xs" style={{ color: themeChrome.subtleInk }}>
                  Add actions to this phase to build animation steps.
                </div>
              ) : (
                <div className="space-y-2 max-h-[260px] overflow-y-auto pr-1">
                  {activePhase.actions.map((action, index) => {
                    const animation = ensureActionAnimation(action);
                    const sourceObject = activePhase.objects.find(
                      (object) => object.id === action.fromObjectId
                    );
                    const targetObject = activePhase.objects.find(
                      (object) => object.id === action.toObjectId
                    );
                    const requiresTarget =
                      action.type === 'pass' || action.type === 'handoff';

                    return (
                      <div
                        key={action.id}
                        className={`rounded border p-2 space-y-2 ${
                          selectedActionId === action.id
                            ? 'border-primary bg-primary/5'
                            : 'border-gray-200'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedActionId(action.id);
                              setSelectedObjectId(null);
                              setSelectedActionType(action.type);
                            }}
                            className="text-left text-xs text-gray-700 hover:text-gray-900"
                          >
                            <span className="font-semibold mr-1">#{index + 1}</span>
                            <span className="capitalize">{action.type}</span>
                            {sourceObject && (
                              <span className="text-gray-500">
                                {' '}
                                {formatObjectLabel(sourceObject)}
                              </span>
                            )}
                            {targetObject && (
                              <span className="text-gray-500">
                                {' '}
                                to {formatObjectLabel(targetObject)}
                              </span>
                            )}
                          </button>
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => moveActionInTimeline(action.id, -1)}
                              disabled={!editingEnabled || index === 0}
                              className="px-1.5 py-0.5 text-[11px] border border-gray-300 rounded disabled:opacity-50"
                            >
                              Up
                            </button>
                            <button
                              type="button"
                              onClick={() => moveActionInTimeline(action.id, 1)}
                              disabled={
                                !editingEnabled ||
                                index === activePhase.actions.length - 1
                              }
                              className="px-1.5 py-0.5 text-[11px] border border-gray-300 rounded disabled:opacity-50"
                            >
                              Down
                            </button>
                          </div>
                        </div>

                        <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
                          <label className="text-[11px] text-gray-600 space-y-1">
                            <span className="block uppercase tracking-wide">Trigger</span>
                            <select
                              value={animation.trigger}
                              disabled={!editingEnabled}
                              onChange={(event) =>
                                updateActionAnimation(action.id, {
                                  trigger: event.target.value as AnimationTrigger,
                                })
                              }
                              className="w-full border border-gray-300 rounded px-2 py-1 text-xs bg-white"
                            >
                              <option value="after_previous">After Previous</option>
                              <option value="with_previous">With Previous</option>
                            </select>
                          </label>

                          <label className="text-[11px] text-gray-600 space-y-1">
                            <span className="block uppercase tracking-wide">Duration (ms)</span>
                            <input
                              type="number"
                              min={120}
                              max={12000}
                              value={Math.round(animation.durationMs)}
                              disabled={!editingEnabled}
                              onChange={(event) =>
                                updateActionAnimation(action.id, {
                                  durationMs: Number(event.target.value),
                                })
                              }
                              className="w-full border border-gray-300 rounded px-2 py-1 text-xs bg-white"
                            />
                          </label>

                          {requiresTarget ? (
                            <label className="text-[11px] text-gray-600 space-y-1">
                              <span className="block uppercase tracking-wide">Target Player</span>
                              <select
                                value={action.toObjectId || ''}
                                disabled={!editingEnabled}
                                onChange={(event) =>
                                  updateActionById(action.id, {
                                    toObjectId: event.target.value || undefined,
                                  })
                                }
                                className="w-full border border-gray-300 rounded px-2 py-1 text-xs bg-white"
                              >
                                <option value="">Select target...</option>
                                {activePhase.objects
                                  .filter((object) => isPlayerObjectType(object.type))
                                  .map((object) => (
                                    <option key={object.id} value={object.id}>
                                      {formatObjectLabel(object)}
                                    </option>
                                  ))}
                              </select>
                            </label>
                          ) : (
                            <div className="text-[11px] text-gray-500 uppercase tracking-wide flex items-center">
                              Visual action
                            </div>
                          )}
                        </div>

                        {requiresTarget && !action.toObjectId && (
                          <div className="text-[11px] text-orange-700 bg-orange-50 border border-orange-200 rounded px-2 py-1">
                            Missing target: possession stays with current owner.
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        {!isWatching && <aside className="bg-white rounded-lg border border-gray-200 p-3 space-y-4">
          <section className="space-y-2">
            <h2 className="text-sm font-semibold text-gray-900">Add Actions</h2>
            <label className="block space-y-1 text-xs text-gray-600">
              <span>Action starts from</span>
              <select aria-label="Action starts from" value={actionSource?.id || ''} disabled={!editingEnabled}
                onChange={(event) => { setSelectedObjectId(event.target.value); setSelectedActionId(null); }}
                className="w-full rounded-lg border border-gray-300 bg-white px-2 py-2 text-sm">
                {!activePhase.objects.length && <option value="">Add a player first</option>}
                {activePhase.objects.map((object) => <option key={object.id} value={object.id}>{formatObjectLabel(object)}</option>)}
              </select>
            </label>
            <div className="grid grid-cols-2 gap-2">
              {(['dribble', 'pass', 'cut', 'screen', 'shot', 'handoff'] as ActionType[]).map((actionType) => (
                <button
                  key={actionType}
                  onClick={() => addAction(actionType)}
                  disabled={!editingEnabled}
                  title={`Add a ${actionType} action from selected object`}
                  className={`px-2 py-1.5 text-xs rounded border ${
                    selectedActionType === actionType
                      ? 'border-primary text-primary bg-primary/10'
                      : 'border-gray-300 text-gray-700'
                  } disabled:opacity-50`}
                >
                  {actionType.charAt(0).toUpperCase() + actionType.slice(1)}
                </button>
              ))}
            </div>
          </section>

          <section className="space-y-2">
            <h2 className="text-sm font-semibold text-gray-900">Add Players</h2>
            <div className="text-[11px] uppercase tracking-wide text-gray-500">Offense</div>
            <div className="grid grid-cols-5 gap-2">
              {[1, 2, 3, 4, 5].map((number) => (
                <button
                  key={`o-${number}`}
                  onClick={() => addObject('offense_player', String(number))}
                  disabled={!editingEnabled}
                  title={`Add offense player ${number}`}
                  className="h-8 w-8 rounded-full border-[2.5px] border-slate-900 bg-amber-50 text-xs font-semibold text-slate-900 shadow-sm disabled:opacity-50"
                >
                  {number}
                </button>
              ))}
            </div>
            <div className="text-[11px] uppercase tracking-wide text-gray-500">Defense</div>
            <div className="grid grid-cols-5 gap-2">
              {[1, 2, 3, 4, 5].map((number) => (
                <button
                  key={`x-${number}`}
                  onClick={() => addObject('defense_player', `X${number}`)}
                  disabled={!editingEnabled}
                  title={`Add defense player x${number}`}
                  className="h-8 w-8 rounded-full border-[2.5px] border-red-800 bg-red-600 text-[11px] font-semibold text-white shadow-sm disabled:opacity-50"
                >
                  x{number}
                </button>
              ))}
            </div>
          </section>

          <section className="space-y-2">
            <h2 className="text-sm font-semibold text-gray-900">Add Misc</h2>
            <div className="grid grid-cols-3 gap-2">
              <button
                onClick={() => addObject('ball', 'B')}
                disabled={!editingEnabled}
                title="Add ball marker"
                className="px-2 py-1.5 text-xs border border-gray-300 rounded disabled:opacity-50"
              >
                Ball
              </button>
              <button
                onClick={() => addObject('cone')}
                disabled={!editingEnabled}
                title="Add cone marker"
                className="px-2 py-1.5 text-xs border border-gray-300 rounded disabled:opacity-50"
              >
                Cone
              </button>
              <button
                onClick={() => addObject('text', 'TEXT')}
                disabled={!editingEnabled}
                title="Add text annotation"
                className="px-2 py-1.5 text-xs border border-gray-300 rounded disabled:opacity-50"
              >
                Text
              </button>
              <button
                onClick={() => addObject('shape_rect')}
                disabled={!editingEnabled}
                title="Add rectangle"
                className="px-2 py-1.5 text-xs border border-gray-300 rounded disabled:opacity-50"
              >
                Rect
              </button>
              <button
                onClick={() => addObject('shape_circle')}
                disabled={!editingEnabled}
                title="Add circle"
                className="px-2 py-1.5 text-xs border border-gray-300 rounded disabled:opacity-50"
              >
                Circle
              </button>
            </div>
          </section>

          <section className="space-y-2 border-t border-gray-200 pt-3">
            <h2 className="text-sm font-semibold text-gray-900">Selection</h2>
            <div className="text-xs text-gray-600">
              {selectedObject
                ? `Object: ${selectedObject.label || selectedObject.type}`
                : 'Object: none'}
            </div>
            <div className="text-xs text-gray-600">
              {selectedAction
                ? `Action: ${selectedAction.type}`
                : 'Action: none'}
            </div>

            <div className="space-y-1 rounded border border-gray-200 bg-gray-50 p-2">
              <div className="text-[11px] uppercase tracking-wide text-gray-500">Phase Ball Owner</div>
              <select
                aria-label="Phase ball owner"
                value={
                  activePhase.ballOwnerObjectId === undefined
                    ? '__carry__'
                    : activePhase.ballOwnerObjectId === null
                    ? '__none__'
                    : activePhase.ballOwnerObjectId
                }
                disabled={!editingEnabled}
                onChange={(event) => setPhaseBallOwner(event.target.value)}
                className="w-full border border-gray-300 rounded px-2 py-1 text-xs bg-white"
              >
                <option value="__carry__">Carry / Auto</option>
                <option value="__none__">None</option>
                {activePhase.objects
                  .filter((object) => isPlayerObjectType(object.type))
                  .map((object) => (
                    <option key={object.id} value={object.id}>
                      {formatObjectLabel(object)}
                    </option>
                  ))}
              </select>
            </div>

            {selectedObject && editingEnabled && (
              <div className="space-y-2 rounded border border-gray-200 bg-gray-50 p-2">
                <div className="text-[11px] uppercase tracking-wide text-gray-500">Object Settings</div>
                {isPlayerObjectType(selectedObject.type) && (
                  <button type="button"
                    onClick={() => setPhaseBallOwner(currentBallOwnerObjectId === selectedObject.id ? '__none__' : selectedObject.id)}
                    className="rounded border border-gray-300 bg-white px-2 py-1 text-xs font-semibold"
                  >
                    {currentBallOwnerObjectId === selectedObject.id ? 'Remove ball' : 'Give ball'}
                  </button>
                )}
                <input
                  value={selectedObject.label || ''}
                  onChange={(event) => updateSelectedObject({ label: event.target.value || undefined })}
                  className="w-full border border-gray-300 rounded px-2 py-1 text-xs bg-white"
                  placeholder="Label"
                />
                {selectedObject.type !== 'shape_rect' && (
                  <div className="space-y-1">
                    <div className="text-[11px] text-gray-500">Size</div>
                    <input
                      type="range"
                      min={10}
                      max={70}
                      value={selectedObject.size || 20}
                      onChange={(event) =>
                        updateSelectedObject({ size: Number(event.target.value) })
                      }
                      className="w-full"
                    />
                  </div>
                )}
                {selectedObject.type === 'shape_rect' && (
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      type="number"
                      min={20}
                      max={260}
                      value={selectedObject.width || 110}
                      onChange={(event) =>
                        updateSelectedObject({ width: Number(event.target.value) || 110 })
                      }
                      className="w-full border border-gray-300 rounded px-2 py-1 text-xs bg-white"
                      placeholder="Width"
                    />
                    <input
                      type="number"
                      min={20}
                      max={220}
                      value={selectedObject.height || 70}
                      onChange={(event) =>
                        updateSelectedObject({ height: Number(event.target.value) || 70 })
                      }
                      className="w-full border border-gray-300 rounded px-2 py-1 text-xs bg-white"
                      placeholder="Height"
                    />
                  </div>
                )}
              </div>
            )}

            {selectedAction && editingEnabled && (
              <div className="space-y-2 rounded border border-gray-200 bg-gray-50 p-2">
                <div className="text-[11px] uppercase tracking-wide text-gray-500">Action Settings</div>
                <select
                  value={selectedAction.type}
                  onChange={(event) =>
                    updateSelectedAction({ type: event.target.value as ActionType })
                  }
                  className="w-full border border-gray-300 rounded px-2 py-1 text-xs bg-white"
                >
                  <option value="dribble">Dribble</option>
                  <option value="pass">Pass</option>
                  <option value="cut">Cut</option>
                  <option value="screen">Screen</option>
                  <option value="shot">Shot</option>
                  <option value="handoff">Handoff</option>
                </select>
                <div className="grid grid-cols-2 gap-2">
                  <label className="text-[11px] text-gray-600 space-y-1">
                    <span className="block uppercase tracking-wide">Trigger</span>
                    <select
                      value={ensureActionAnimation(selectedAction).trigger}
                      onChange={(event) =>
                        updateActionAnimation(selectedAction.id, {
                          trigger: event.target.value as AnimationTrigger,
                        })
                      }
                      className="w-full border border-gray-300 rounded px-2 py-1 text-xs bg-white"
                    >
                      <option value="after_previous">After Previous</option>
                      <option value="with_previous">With Previous</option>
                    </select>
                  </label>
                  <label className="text-[11px] text-gray-600 space-y-1">
                    <span className="block uppercase tracking-wide">Duration</span>
                    <input
                      type="number"
                      min={120}
                      max={12000}
                      value={Math.round(ensureActionAnimation(selectedAction).durationMs)}
                      onChange={(event) =>
                        updateActionAnimation(selectedAction.id, {
                          durationMs: Number(event.target.value),
                        })
                      }
                      className="w-full border border-gray-300 rounded px-2 py-1 text-xs bg-white"
                    />
                  </label>
                </div>
                {(selectedAction.type === 'pass' || selectedAction.type === 'handoff') && (
                  <label className="text-[11px] text-gray-600 space-y-1">
                    <span className="block uppercase tracking-wide">Target Player</span>
                    <select
                      value={selectedAction.toObjectId || ''}
                      onChange={(event) =>
                        updateSelectedAction({
                          toObjectId: event.target.value || undefined,
                        })
                      }
                      className="w-full border border-gray-300 rounded px-2 py-1 text-xs bg-white"
                    >
                      <option value="">Select target...</option>
                      {activePhase.objects
                        .filter((object) => isPlayerObjectType(object.type))
                        .map((object) => (
                          <option key={object.id} value={object.id}>
                            {formatObjectLabel(object)}
                          </option>
                        ))}
                    </select>
                  </label>
                )}
              </div>
            )}

            <div className="flex gap-2">
              <button
                onClick={removeSelectedObject}
                disabled={!editingEnabled || !selectedObjectId}
                className="px-2 py-1 text-xs border border-red-300 text-red-700 rounded disabled:opacity-50"
                title="Remove selected object (Delete)"
              >
                Remove Object
              </button>
              <button
                onClick={removeSelectedAction}
                disabled={!editingEnabled || !selectedActionId}
                className="px-2 py-1 text-xs border border-red-300 text-red-700 rounded disabled:opacity-50"
                title="Remove selected action (Delete)"
              >
                Remove Action
              </button>
            </div>
          </section>

          <section className="space-y-1 border-t border-gray-200 pt-3">
            <h2 className="text-sm font-semibold text-gray-900">Version</h2>
            <p className="text-xs text-gray-600">Current version: {play.version}</p>
            <p className="text-xs text-gray-600">Tags: {allTags.join(', ') || 'none'}</p>
          </section>
        </aside>}
      </div>
      </div>

      {toasts.map((toast) => (
        <Toast
          key={toast.id}
          variant={toast.variant}
          defaultOpen
          duration={3200}
          onOpenChange={(open) => {
            if (!open) {
              setToasts((prev) => prev.filter((item) => item.id !== toast.id));
            }
          }}
        >
          <div className="grid gap-1">
            <ToastTitle>{toast.title}</ToastTitle>
            {toast.description && <ToastDescription>{toast.description}</ToastDescription>}
          </div>
          <ToastClose />
        </Toast>
      ))}
      <ToastViewport />
    </ToastProvider>
  );
}
