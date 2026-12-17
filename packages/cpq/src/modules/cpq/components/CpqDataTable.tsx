"use client"
import * as React from 'react'
import type { RowData } from '@tanstack/react-table'
import { DataTable, type DataTableProps } from '@open-mercato/ui/backend/DataTable'
import { useSavedViewFilters } from './useSavedViewFilters'

/**
 * CPQ's DataTable: the framework table whose saved views (Perspectives) keep
 * the FilterBar filters. A list with `perspective` and `filters` stores them as
 * the advanced-filter tree the framework keeps and restores them from it
 * (`useSavedViewFilters`, `lib/savedViewFilters.ts`). Every other prop goes
 * through unchanged.
 */
export function CpqDataTable<T extends RowData>(input: DataTableProps<T>) {
  const { props, overlay } = useSavedViewFilters(input)
  return (
    <>
      <DataTable<T> {...props} />
      {overlay}
    </>
  )
}
