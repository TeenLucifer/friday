import { useTasks } from '@/modules/tasks';

/** Safely reads `TasksContext` without throwing when a chat component is mounted standalone in tests. */
export function useTasksSafe(): ReturnType<typeof useTasks> | null {
  try {
    // `useTasks()` unconditionally invokes `useContext(TasksContext)` before throwing if provider is absent,
    // so hook call order is strictly preserved across renders.
    // eslint-disable-next-line react-hooks/rules-of-hooks
    return useTasks();
  } catch {
    return null;
  }
}
