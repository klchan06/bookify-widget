import React, { useEffect, useMemo, useState } from 'react';
import { Plus, Trash2, Copy, Coffee } from 'lucide-react';
import { DAYS_OF_WEEK } from '@bookify/shared';
import type { Employee, EmployeeBreak } from '@bookify/shared';
import { Modal } from './Modal';
import { Button } from './Button';
import { TimePicker } from './TimePicker';
import { LoadingSpinner } from './LoadingScreen';
import { useEmployeeBreaks, useUpdateEmployeeBreaks, useWorkingHours } from '../hooks/useEmployees';
import toast from 'react-hot-toast';

/** Weergavevolgorde: maandag eerst, zondag laatst. */
const DAY_ORDER = [1, 2, 3, 4, 5, 6, 0];

interface DraftBreak {
  key: string;
  startTime: string;
  endTime: string;
  label: string;
}

function toMinutes(time: string): number {
  const [h, m] = time.split(':').map(Number);
  return h * 60 + m;
}

function newKey(): string {
  return Math.random().toString(36).slice(2);
}

export function EmployeeBreaksModal({
  isOpen,
  onClose,
  employee,
}: {
  isOpen: boolean;
  onClose: () => void;
  employee: Employee;
}) {
  const { data: breaks, isLoading } = useEmployeeBreaks(employee.id);
  const { data: workingHours } = useWorkingHours(employee.id);
  const updateBreaks = useUpdateEmployeeBreaks();

  // Pauzes per dag; meerdere per dag zijn toegestaan
  const [draft, setDraft] = useState<Record<number, DraftBreak[]>>({});

  useEffect(() => {
    if (!breaks) return;
    const map: Record<number, DraftBreak[]> = {};
    for (const day of DAY_ORDER) map[day] = [];
    for (const b of breaks as EmployeeBreak[]) {
      (map[b.dayOfWeek] ||= []).push({
        key: b.id,
        startTime: b.startTime,
        endTime: b.endTime,
        label: b.label || '',
      });
    }
    for (const day of DAY_ORDER) {
      map[day].sort((a, b) => toMinutes(a.startTime) - toMinutes(b.startTime));
    }
    setDraft(map);
  }, [breaks]);

  const hoursByDay = useMemo(() => {
    const map: Record<number, { isWorking: boolean; startTime: string; endTime: string }> = {};
    for (const day of DAY_ORDER) {
      const wh = workingHours?.find((h) => h.dayOfWeek === day);
      map[day] = {
        isWorking: wh?.isWorking ?? false,
        startTime: wh?.startTime ?? '09:00',
        endTime: wh?.endTime ?? '17:00',
      };
    }
    return map;
  }, [workingHours]);

  const addBreak = (day: number) => {
    const wh = hoursByDay[day];
    const existing = draft[day] || [];
    // Nieuwe pauze na de laatste bestaande, standaard een half uur
    const lastEnd = existing.length ? toMinutes(existing[existing.length - 1].endTime) : toMinutes(wh.startTime) + 180;
    const dayEnd = toMinutes(wh.endTime);
    const start = Math.min(lastEnd + 30, Math.max(dayEnd - 30, toMinutes(wh.startTime)));
    const end = Math.min(start + 30, dayEnd);
    const fmt = (min: number) =>
      `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

    setDraft((prev) => ({
      ...prev,
      [day]: [...existing, { key: newKey(), startTime: fmt(start), endTime: fmt(end), label: '' }],
    }));
  };

  const removeBreak = (day: number, key: string) => {
    setDraft((prev) => ({ ...prev, [day]: (prev[day] || []).filter((b) => b.key !== key) }));
  };

  const updateBreak = (day: number, key: string, patch: Partial<DraftBreak>) => {
    setDraft((prev) => ({
      ...prev,
      [day]: (prev[day] || []).map((b) => (b.key === key ? { ...b, ...patch } : b)),
    }));
  };

  /** Kopieer de pauzes van deze dag naar alle andere dagen waarop wordt gewerkt. */
  const copyToOtherDays = (day: number) => {
    const source = draft[day] || [];
    if (source.length === 0) {
      toast.error('Er staan geen pauzes op deze dag om te kopiëren');
      return;
    }
    const targets = DAY_ORDER.filter((t) => t !== day && hoursByDay[t].isWorking);
    if (targets.length === 0) {
      toast.error('Er zijn geen andere werkdagen om naar te kopiëren');
      return;
    }
    setDraft((prev) => {
      const next = { ...prev };
      for (const target of targets) {
        next[target] = source.map((b) => ({ ...b, key: newKey() }));
      }
      return next;
    });
    toast.success(`Gekopieerd naar ${targets.length} andere werkdag${targets.length === 1 ? '' : 'en'}`);
  };

  /** Lokale controle, zodat fouten meteen zichtbaar zijn en niet pas na opslaan. */
  const problems = useMemo(() => {
    const found: Record<string, string> = {};
    for (const day of DAY_ORDER) {
      const list = [...(draft[day] || [])].sort((a, b) => toMinutes(a.startTime) - toMinutes(b.startTime));
      const wh = hoursByDay[day];
      for (let i = 0; i < list.length; i++) {
        const b = list[i];
        if (toMinutes(b.endTime) <= toMinutes(b.startTime)) {
          found[b.key] = 'Eindtijd moet na de starttijd liggen';
        } else if (!wh.isWorking) {
          found[b.key] = `${employee.name} werkt niet op ${DAYS_OF_WEEK[day].toLowerCase()}`;
        } else if (toMinutes(b.startTime) < toMinutes(wh.startTime) || toMinutes(b.endTime) > toMinutes(wh.endTime)) {
          found[b.key] = `Valt buiten de werkuren (${wh.startTime} - ${wh.endTime})`;
        } else if (i > 0 && toMinutes(b.startTime) < toMinutes(list[i - 1].endTime)) {
          found[b.key] = 'Overlapt met de vorige pauze';
        }
      }
    }
    return found;
  }, [draft, hoursByDay, employee.name]);

  const totalBreaks = DAY_ORDER.reduce((sum, d) => sum + (draft[d]?.length || 0), 0);

  const handleSave = () => {
    if (Object.keys(problems).length > 0) {
      toast.error('Los eerst de gemarkeerde pauzes op');
      return;
    }
    const payload = DAY_ORDER.flatMap((day) =>
      (draft[day] || []).map((b) => ({
        dayOfWeek: day,
        startTime: b.startTime,
        endTime: b.endTime,
        label: b.label.trim() || null,
      }))
    );
    updateBreaks.mutate({ id: employee.id, breaks: payload }, { onSuccess: onClose });
  };

  return (
    <Modal isOpen={isOpen} onClose={onClose} title={`Pauzes - ${employee.name}`} size="lg">
      {isLoading ? (
        <LoadingSpinner />
      ) : (
        <div className="space-y-4">
          <p className="text-sm text-gray-600">
            Tijdens een pauze kunnen klanten niets online boeken en blijft het blok in de agenda vrij.
            Je kunt meerdere pauzes op een dag zetten.
          </p>

          <div className="divide-y divide-gray-200 border border-gray-200 rounded-lg">
            {DAY_ORDER.map((day) => {
              const wh = hoursByDay[day];
              const list = draft[day] || [];
              return (
                <div key={day} className="p-3 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-baseline gap-2 min-w-0">
                      <span className="text-sm font-medium text-gray-900">{DAYS_OF_WEEK[day]}</span>
                      <span className="text-xs text-gray-400 truncate">
                        {wh.isWorking ? `werkt ${wh.startTime} - ${wh.endTime}` : 'werkt niet'}
                      </span>
                    </div>
                    <div className="flex items-center gap-1 flex-shrink-0">
                      {list.length > 0 && (
                        <Button
                          size="sm"
                          variant="ghost"
                          icon={<Copy className="w-4 h-4" />}
                          onClick={() => copyToOtherDays(day)}
                          title="Kopieer naar andere werkdagen"
                        />
                      )}
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={<Plus className="w-4 h-4" />}
                        onClick={() => addBreak(day)}
                        disabled={!wh.isWorking}
                        title={wh.isWorking ? 'Pauze toevoegen' : 'Zet eerst werkuren voor deze dag'}
                      >
                        Pauze
                      </Button>
                    </div>
                  </div>

                  {list.length === 0 ? (
                    <p className="text-xs text-gray-400">Geen pauzes</p>
                  ) : (
                    list.map((b) => (
                      <div key={b.key} className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <Coffee className="w-4 h-4 text-amber-500 flex-shrink-0" />
                          <TimePicker
                            value={b.startTime}
                            onChange={(t) => updateBreak(day, b.key, { startTime: t })}
                          />
                          <span className="text-gray-400">-</span>
                          <TimePicker
                            value={b.endTime}
                            onChange={(t) => updateBreak(day, b.key, { endTime: t })}
                          />
                          <input
                            value={b.label}
                            onChange={(e) => updateBreak(day, b.key, { label: e.target.value })}
                            placeholder="Naam (bijv. Lunch)"
                            maxLength={40}
                            className="input-field flex-1 min-w-[8rem]"
                          />
                          <Button
                            size="sm"
                            variant="ghost"
                            icon={<Trash2 className="w-4 h-4" />}
                            onClick={() => removeBreak(day, b.key)}
                            className="text-red-500 hover:text-red-700 hover:bg-red-50"
                            title="Pauze verwijderen"
                          />
                        </div>
                        {problems[b.key] && (
                          <p className="text-xs text-red-600 pl-6">{problems[b.key]}</p>
                        )}
                      </div>
                    ))
                  )}
                </div>
              );
            })}
          </div>

          <div className="flex items-center justify-between gap-3 pt-4 border-t border-gray-100">
            <span className="text-xs text-gray-400">
              {totalBreaks === 0 ? 'Geen pauzes ingesteld' : `${totalBreaks} pauze${totalBreaks === 1 ? '' : 's'} per week`}
            </span>
            <div className="flex gap-3">
              <Button variant="secondary" onClick={onClose}>
                Annuleren
              </Button>
              <Button onClick={handleSave} loading={updateBreaks.isPending}>
                Opslaan
              </Button>
            </div>
          </div>
        </div>
      )}
    </Modal>
  );
}
