import type {ReactNode} from 'react';

interface SurfaceCardProps {
  children: ReactNode;
  className?: string;
}

export function SurfaceCard({children, className = ''}: SurfaceCardProps) {
  return (
    <section
      className={`rounded-xl border border-slate-200 bg-white p-5 sm:p-6 ${className}`}
    >
      {children}
    </section>
  );
}
