import {BookOpen, Lock, Users} from 'lucide-react';
import {SurfaceCard} from '../components/ui/Card';
import type {PageId} from '../types/notice';

interface AboutPageProps {
  onNavigate: (page: PageId) => void;
}

const PRINCIPLES = [
  {
    icon: Users,
    title: 'Built for students and parents',
    description:
      'School communications often mix policy text, dates, and optional notes together. NoticeLens AI separates what matters most for families.',
  },
  {
    icon: BookOpen,
    title: 'Clear, plain-language structure',
    description:
      'Notices are organized into a consistent summary, key dates, and an actionable checklist so nothing slips through the cracks.',
  },
  {
    icon: Lock,
    title: 'Server-side security boundary',
    description:
      'AI credentials and processing stay strictly on the Node.js backend—API keys are never exposed in browser code.',
  },
] as const;

export function AboutPage({onNavigate}: AboutPageProps) {
  return (
    <div className="space-y-8">
      <SurfaceCard>
        <div className="max-w-3xl space-y-3">
          <p className="text-xs font-medium tracking-wide text-slate-500">
            Mission · NoticeLens AI
          </p>
          <h2 className="font-display text-xl font-bold tracking-tight text-slate-900 [text-wrap:balance] sm:text-2xl">
            Helping families understand school communications at a glance.
          </h2>
          <p className="text-sm leading-relaxed text-slate-600 sm:text-base">
            NoticeLens AI is a dedicated workspace designed to help parents,
            guardians, and students read school notices clearly and stay ahead
            of important deadlines, permission forms, and school events.
          </p>
        </div>

        <div className="mt-6 flex flex-wrap gap-3 border-t border-slate-200 pt-5">
          <a
            href="/"
            onClick={(event) => {
              event.preventDefault();
              onNavigate('home');
            }}
            className="inline-flex min-h-[44px] items-center justify-center rounded-lg bg-blue-700 px-5 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-blue-800 whitespace-nowrap"
          >
            Return to Dashboard
          </a>
          <a
            href="/upload"
            onClick={(event) => {
              event.preventDefault();
              onNavigate('upload');
            }}
            className="inline-flex min-h-[44px] items-center justify-center rounded-lg border border-slate-300 bg-white px-4 py-2.5 text-sm font-medium text-slate-800 transition-colors hover:bg-slate-50 whitespace-nowrap"
          >
            Prepare a Notice
          </a>
        </div>
      </SurfaceCard>

      <section aria-labelledby="principles-heading" className="space-y-4">
        <h2
          id="principles-heading"
          className="font-display text-lg font-semibold text-slate-900"
        >
          Design &amp; Architecture Principles
        </h2>

        <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
          {PRINCIPLES.map((item) => {
            const Icon = item.icon;
            return (
              <SurfaceCard key={item.title}>
                <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-slate-100 text-slate-700">
                  <Icon className="h-5 w-5" aria-hidden="true" />
                </div>
                <h3 className="mt-4 font-display text-base font-semibold text-slate-900">
                  {item.title}
                </h3>
                <p className="mt-1.5 text-sm leading-relaxed text-slate-600">
                  {item.description}
                </p>
              </SurfaceCard>
            );
          })}
        </div>
      </section>

      <SurfaceCard>
        <h2 className="font-display text-base font-semibold text-slate-900">
          Project Status
        </h2>
        <dl className="mt-4 grid grid-cols-1 gap-4 border-t border-slate-200 pt-4 text-sm sm:grid-cols-3">
          <div>
            <dt className="text-xs font-medium text-slate-500">Current Stage</dt>
            <dd className="mt-1 font-medium text-slate-900">
              Task 1.1 · Initial Project Setup
            </dd>
          </div>
          <div>
            <dt className="text-xs font-medium text-slate-500">Architecture</dt>
            <dd className="mt-1 font-medium text-slate-900">
              React, TypeScript, Tailwind CSS &amp; Node.js
            </dd>
          </div>
          <div>
            <dt className="text-xs font-medium text-slate-500">Upcoming Next</dt>
            <dd className="mt-1 font-medium text-slate-900">
              Document Upload &amp; AI Analysis Pipeline
            </dd>
          </div>
        </dl>
      </SurfaceCard>
    </div>
  );
}
