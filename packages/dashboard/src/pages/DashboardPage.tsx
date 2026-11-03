import React, { useState } from 'react';
import { format } from 'date-fns';
import { nl } from 'date-fns/locale';
import { CalendarDays, TrendingUp, Users, Clock, Plus, Ban } from 'lucide-react';
import { Card } from '../components/Card';
import { Badge } from '../components/Badge';
import { Avatar } from '../components/Avatar';
import { Button } from '../components/Button';
import { LoadingSpinner } from '../components/LoadingScreen';
import { EmptyState } from '../components/EmptyState';
import { NewBookingModal } from './agenda/NewBookingModal';
import { useBookings, useBookingStats } from '../hooks/useBookings';
import { useAuth, useIsManager } from '../hooks/useAuth';

/** Kort datumformaat voor de periode-regel, bijv. "7 sep". */
function shortDate(dateStr?: string): string {
  if (!dateStr) return '';
  return format(new Date(dateStr + 'T00:00:00'), 'd MMM', { locale: nl });
}

export function DashboardPage() {
  const { data: stats, isLoading: statsLoading } = useBookingStats();
  const { user } = useAuth();
  const isManager = useIsManager();
  // De server bepaalt welke dag "vandaag" is in de tijdzone van de salon; de lijst
  // hieronder moet dezelfde dag tonen als het cijfer op de kaart.
  const today = stats?.date ?? format(new Date(), 'yyyy-MM-dd');
  // Een medewerker ziet alleen zijn eigen afspraken, net als de cijfers erboven
  const { data: todayBookings, isLoading: bookingsLoading } = useBookings({
    date: today,
    employeeId: isManager ? undefined : user?.employeeId,
  });
  const own = stats?.scope === 'own';
  // Geannuleerd hoort niet bij "vandaag"; in de agenda blijven ze doorgestreept zichtbaar
  const activeTodayBookings = (todayBookings ?? []).filter((b) => b.status !== 'cancelled');
  const [showNewBooking, setShowNewBooking] = useState(false);

  const formatCurrency = (cents: number) => {
    return new Intl.NumberFormat('nl-NL', {
      style: 'currency',
      currency: 'EUR',
    }).format(cents / 100);
  };

  // Alle actieve medewerkers, ook met 0 afspraken: dan is in een oogopslag te zien
  // dat er voor iemand niets staat, in plaats van dat die regel gewoon verdwijnt.
  // Bij alleen eigen cijfers is een uitsplitsing per medewerker zinloos
  const perEmployee = own ? [] : stats?.perEmployee ?? [];
  const weekPeriod = stats ? `${shortDate(stats.weekStart)} t/m ${shortDate(stats.weekEnd)}` : undefined;
  const monthPeriod = stats
    ? `${stats.monthBookingCount} afspra${stats.monthBookingCount === 1 ? 'ak' : 'ken'} in de hele maand`
    : undefined;

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Dashboard</h1>
          <p className="text-gray-500 mt-1">
            {format(new Date(today + 'T00:00:00'), 'EEEE d MMMM yyyy', { locale: nl })}
          </p>
        </div>
        <Button className="w-full sm:w-auto" icon={<Plus className="w-4 h-4" />} onClick={() => setShowNewBooking(true)}>
          Nieuwe afspraak
        </Button>
      </div>

      {/* Stats cards */}
      {statsLoading ? (
        <LoadingSpinner />
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <Card
            title={own ? 'Jouw afspraken vandaag' : 'Afspraken vandaag'}
            value={stats?.todayCount ?? 0}
            icon={<CalendarDays className="w-6 h-6" />}
            breakdown={perEmployee.map((e) => ({ label: e.name, value: e.todayCount }))}
          />
          <Card
            title={
              (own ? 'Jouw afspraken ' : 'Afspraken ') +
              (stats?.weekNumber ? `week ${stats.weekNumber}` : 'deze week')
            }
            value={stats?.weekCount ?? 0}
            subtitle={weekPeriod}
            icon={<Clock className="w-6 h-6" />}
            breakdown={perEmployee.map((e) => ({ label: e.name, value: e.weekCount }))}
          />
          <Card
            title={(own ? 'Jouw omzet ' : 'Omzet ') + (stats?.monthLabel ?? 'deze maand')}
            value={formatCurrency(stats?.monthRevenue ?? 0)}
            subtitle={monthPeriod}
            icon={<TrendingUp className="w-6 h-6" />}
            breakdown={[
              { label: 'Al geweest', value: formatCurrency(stats?.monthRevenueRealized ?? 0) },
              { label: 'Staat nog gepland', value: formatCurrency(stats?.monthRevenueUpcoming ?? 0) },
              // Eigenaar ziet ook wat iedere medewerker deze maand binnenbrengt
              ...perEmployee.map((e) => ({ label: e.name, value: formatCurrency(e.monthRevenue) })),
            ]}
          />
          <Card
            title={own ? 'Jouw klanten' : 'Klanten totaal'}
            value={stats?.totalCustomers ?? 0}
            icon={<Users className="w-6 h-6" />}
          />
        </div>
      )}

      {/* Today's bookings */}
      <div className="card">
        <h2 className="text-lg font-semibold text-gray-900 mb-4">{own ? 'Jouw afspraken vandaag' : 'Afspraken vandaag'}</h2>
        {bookingsLoading ? (
          <LoadingSpinner />
        ) : !activeTodayBookings.length ? (
          <EmptyState
            title="Geen afspraken vandaag"
            description="Er zijn geen afspraken ingepland voor vandaag."
            icon={<Ban className="w-8 h-8" />}
          />
        ) : (
          <div className="divide-y divide-gray-100">
            {[...activeTodayBookings]
              .sort((a, b) => a.startTime.localeCompare(b.startTime))
              .map((booking) => (
                <div
                  key={booking.id}
                  className="flex items-center gap-3 sm:gap-4 py-3 hover:bg-gray-50 active:bg-gray-100 rounded-lg px-2 -mx-2 min-h-[56px]"
                >
                  <div className="text-sm font-mono font-medium text-gray-900 w-20">
                    {booking.startTime} - {booking.endTime}
                  </div>
                  <div className="flex items-center gap-3 flex-1 min-w-0">
                    {booking.customer && (
                      <Avatar name={booking.customer.name} size="sm" />
                    )}
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-gray-900 truncate">
                        {booking.customer?.name || 'Onbekend'}
                      </p>
                      <p className="text-xs text-gray-500 truncate">
                        {booking.service?.name}
                        {/* Ook op mobiel zichtbaar bij wie de afspraak staat */}
                        {booking.employee?.name && (
                          <span className="sm:hidden"> · {booking.employee.name}</span>
                        )}
                      </p>
                    </div>
                  </div>
                  <div className="hidden sm:block text-sm text-gray-500">
                    {booking.employee?.name}
                  </div>
                  <Badge status={booking.status} />
                </div>
              ))}
          </div>
        )}
      </div>

      <NewBookingModal
        isOpen={showNewBooking}
        onClose={() => setShowNewBooking(false)}
      />
    </div>
  );
}
