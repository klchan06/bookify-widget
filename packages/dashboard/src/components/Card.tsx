import React from 'react';

interface CardProps {
  title: string;
  value: string | number;
  subtitle?: string;
  icon?: React.ReactNode;
  trend?: { value: number; label: string };
  /** Uitsplitsing onder het hoofdgetal, bijv. per medewerker */
  breakdown?: Array<{ label: string; value: string | number }>;
}

export function Card({ title, value, subtitle, icon, trend, breakdown }: CardProps) {
  return (
    <div className="card">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-gray-500">{title}</p>
          <p className="text-2xl font-bold text-gray-900 mt-1">{value}</p>
          {subtitle && <p className="text-sm text-gray-500 mt-1">{subtitle}</p>}
          {trend && (
            <p className={`text-sm mt-1 ${trend.value >= 0 ? 'text-green-600' : 'text-red-600'}`}>
              {trend.value >= 0 ? '+' : ''}{trend.value}% {trend.label}
            </p>
          )}
          {breakdown && breakdown.length > 0 && (
            <dl className="mt-3 pt-3 border-t border-gray-100 space-y-1.5">
              {breakdown.map((row) => (
                <div key={row.label} className="flex items-baseline justify-between gap-2">
                  <dt className="text-sm text-gray-500 truncate">{row.label}</dt>
                  <dd className="text-sm font-semibold text-gray-900 tabular-nums flex-shrink-0">
                    {row.value}
                  </dd>
                </div>
              ))}
            </dl>
          )}
        </div>
        {icon && (
          <div className="p-3 bg-brand-50 rounded-lg text-brand-600 flex-shrink-0">
            {icon}
          </div>
        )}
      </div>
    </div>
  );
}
