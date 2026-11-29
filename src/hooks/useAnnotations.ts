import { useSyncExternalStore } from 'react';
import { annotationStore, type AnnotationState } from '../state/annotationStore';

export function useAnnotations(): AnnotationState {
  return useSyncExternalStore(annotationStore.subscribe, annotationStore.getSnapshot);
}
