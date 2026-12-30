import type { ReactNode, RefObject } from 'react';

type ShellMinimalViewProps = {
  terminalContainerRef: RefObject<HTMLDivElement>;
  overlay?: ReactNode;
  startingIndicator?: ReactNode;
  viewportChip?: ReactNode;
};

/** Rendered by Shell in minimal mode to show the bare terminal container while keeping connecting/error states visible. */
export default function ShellMinimalView({
  terminalContainerRef,
  overlay,
  startingIndicator,
  viewportChip,
}: ShellMinimalViewProps) {
  return (
    <div className="relative h-full w-full bg-card">
      <div
        ref={terminalContainerRef}
        className="h-full w-full focus:outline-none"
        style={{ outline: 'none' }}
      />
      {viewportChip}
      {startingIndicator}
      {overlay}
    </div>
  );
}
