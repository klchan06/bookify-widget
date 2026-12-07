import React from 'react';
import { NavLink } from 'react-router-dom';
import {
  LayoutDashboard,
  Calendar,
  Scissors,
  Users,
  UserCircle,
  Settings,
  X,
} from 'lucide-react';
import { useIsManager } from '../hooks/useAuth';

const navItems = [
  { to: '/', icon: LayoutDashboard, label: 'Dashboard' },
  { to: '/agenda', icon: Calendar, label: 'Agenda' },
  { to: '/diensten', icon: Scissors, label: 'Diensten' },
  // Medewerker ziet hier alleen zijn eigen werktijden
  { to: '/medewerkers', icon: Users, label: 'Medewerkers', employeeLabel: 'Mijn werktijden' },
  { to: '/klanten', icon: UserCircle, label: 'Klanten' },
  { to: '/instellingen', icon: Settings, label: 'Instellingen' },
];

interface SidebarProps {
  isOpen: boolean;
  onClose: () => void;
}

export function Sidebar({ isOpen, onClose }: SidebarProps) {
  const isManager = useIsManager();

  return (
    <>
      {/* Mobile overlay */}
      {isOpen && (
        <div
          className="fixed inset-0 bg-black/50 z-40 lg:hidden"
          onClick={onClose}
        />
      )}

      <aside
        className={`fixed top-0 left-0 h-full w-64 bg-sidebar-bg z-50 transform transition-transform duration-200 lg:translate-x-0 lg:static lg:z-auto safe-top ${
          isOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        {/* Logo */}
        <div className="flex items-center justify-between h-16 px-6 border-b border-white/10">
          <div className="flex items-center gap-2">
            <Calendar className="w-7 h-7 text-brand-400" />
            <span className="text-xl font-bold text-white">Boekgerust</span>
          </div>
          <button
            onClick={onClose}
            className="lg:hidden p-2 text-sidebar-text hover:text-white rounded min-w-[44px] min-h-[44px] flex items-center justify-center"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Navigation */}
        <nav className="px-3 py-4 space-y-1">
          {navItems.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.to === '/'}
              onClick={onClose}
              className={({ isActive }) =>
                `flex items-center gap-3 px-3 py-3 rounded-lg text-sm font-medium transition-colors min-h-[48px] ${
                  isActive
                    ? 'bg-sidebar-active text-sidebar-text-active'
                    : 'text-sidebar-text hover:bg-sidebar-hover hover:text-sidebar-text-active'
                }`
              }
            >
              <item.icon className="w-5 h-5" />
              {(!isManager && item.employeeLabel) || item.label}
            </NavLink>
          ))}
        </nav>
      </aside>
    </>
  );
}
