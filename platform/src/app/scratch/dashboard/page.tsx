'use client';

/**
 * /scratch/dashboard — PLACEHOLDER (owner 2026-11-30 Lane B #5 moved the dashboard here). No dashboard page existed
 * yet; WP-W7 builds the real one (balances per club, pending links, messages, cards held by removed users, …).
 */

import React from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';

export default function ScratchDashboardPage() {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Scratch cards</CardTitle>
        <CardDescription>Your scratch-card dashboard is being prepared.</CardDescription>
      </CardHeader>
      <CardContent>
        <p className="text-sm text-gray-600">Use the menu to open the other scratch-card screens.</p>
      </CardContent>
    </Card>
  );
}
