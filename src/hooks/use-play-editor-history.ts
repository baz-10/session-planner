'use client';

import { useCallback, useReducer, type SetStateAction } from 'react';
import type { BasketballPlayDocument, CourtTemplate, PlayType } from '@/lib/plays/diagram-types';

export interface EditablePlayState {
  id?: string;
  name: string;
  description: string;
  playType: PlayType;
  courtTemplate: CourtTemplate;
  tagsInput: string;
  diagram: BasketballPlayDocument;
  version: number;
  thumbnailDataUrl: string | null;
}

interface History {
  past: EditablePlayState[];
  present: EditablePlayState;
  future: EditablePlayState[];
}
type Action = { type: 'edit' | 'reset' | 'saved'; update: SetStateAction<EditablePlayState> }
  | { type: 'undo' } | { type: 'redo' };

function restoreContent(current: EditablePlayState, previous: EditablePlayState): EditablePlayState {
  // Undo content without undoing a successful create or the saved row version.
  return { ...previous, id: current.id, version: current.version, thumbnailDataUrl: current.thumbnailDataUrl };
}

function reduceHistory(state: History, action: Action): History {
  if (action.type === 'undo') {
    if (!state.past.length) return state;
    return {
      past: state.past.slice(0, -1),
      present: restoreContent(state.present, state.past[state.past.length - 1]),
      future: [state.present, ...state.future],
    };
  }
  if (action.type === 'redo') {
    if (!state.future.length) return state;
    return {
      past: [...state.past, state.present],
      present: restoreContent(state.present, state.future[0]),
      future: state.future.slice(1),
    };
  }
  const present = typeof action.update === 'function' ? action.update(state.present) : action.update;
  if (action.type === 'reset') return { past: [], present, future: [] };
  if (action.type === 'saved') return { ...state, present };
  return { past: [...state.past, state.present].slice(-60), present, future: [] };
}

export function usePlayEditorHistory(initial: () => EditablePlayState) {
  const [state, dispatch] = useReducer(reduceHistory, undefined, () => ({ past: [], present: initial(), future: [] }));
  return {
    play: state.present,
    setPlay: useCallback((update: SetStateAction<EditablePlayState>) => dispatch({ type: 'edit', update }), []),
    resetPlay: useCallback((update: SetStateAction<EditablePlayState>) => dispatch({ type: 'reset', update }), []),
    recordSavedPlay: useCallback((update: SetStateAction<EditablePlayState>) => dispatch({ type: 'saved', update }), []),
    undo: useCallback(() => dispatch({ type: 'undo' }), []),
    redo: useCallback(() => dispatch({ type: 'redo' }), []),
    canUndo: state.past.length > 0,
    canRedo: state.future.length > 0,
  };
}
