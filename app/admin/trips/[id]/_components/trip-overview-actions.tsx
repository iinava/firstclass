"use client"

import * as React from "react"
import { ChevronDownIcon, PencilIcon, PlusIcon, Trash2Icon, XCircleIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { ConfirmDialog } from "@/components/shared/confirm-dialog"
import type { BookingDay } from "@/db/schemas/booking.schema"
import { useActionMutation } from "@/hooks/use-action-mutation"
import { qk } from "@/lib/query-keys"
import { BOOKING_STATUSES, BOOKING_STATUS_LABELS } from "@/validations/booking.validation"
import { TripFormDialog, type TripFormBooking } from "../../_components/trip-form-dialog"
import { deleteTripDay, removePax, updateBookingStatus } from "../../actions"
import { PaxDialog } from "./pax-dialog"
import { TripDayDialog } from "./trip-day-dialog"

/** The buttons on TripOverview. The page around them is rendered on the server. */

export function TripActions({
  trip,
  status,
}: {
  trip: TripFormBooking
  status: (typeof BOOKING_STATUSES)[number]
}) {
  const [editOpen, setEditOpen] = React.useState(false)
  const statusMutation = useActionMutation({
    action: updateBookingStatus,
    successMessage: "Status updated",
    invalidate: [qk.bookings.all],
  })

  if (status === "cancelled") return null

  return (
    <>
      <Button variant="outline" size="sm" onClick={() => setEditOpen(true)}>
        <PencilIcon data-icon="inline-start" />
        Edit trip
      </Button>
      {status !== "completed" && (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={<Button variant="outline" size="sm" disabled={statusMutation.isPending} />}
          >
            Set status
            <ChevronDownIcon data-icon="inline-end" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-44">
            {BOOKING_STATUSES.filter((next) => next !== "cancelled" && next !== status).map(
              (next) => (
                <DropdownMenuItem
                  key={next}
                  onClick={() => statusMutation.mutate({ id: trip.id, status: next })}
                >
                  {BOOKING_STATUS_LABELS[next]}
                </DropdownMenuItem>
              )
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      <TripFormDialog open={editOpen} onOpenChange={setEditOpen} booking={trip} hideMoney />
    </>
  )
}

export function AddDay({ tripId, nextDayNumber }: { tripId: string; nextDayNumber: number }) {
  const [open, setOpen] = React.useState(false)
  return (
    <>
      <Button size="sm" onClick={() => setOpen(true)}>
        <PlusIcon data-icon="inline-start" />
        Add day
      </Button>
      <TripDayDialog
        open={open}
        onOpenChange={setOpen}
        bookingId={tripId}
        nextDayNumber={nextDayNumber}
      />
    </>
  )
}

export function DayActions({ tripId, day }: { tripId: string; day: BookingDay }) {
  const [editOpen, setEditOpen] = React.useState(false)
  const [deleteOpen, setDeleteOpen] = React.useState(false)
  const remove = useActionMutation({
    action: deleteTripDay,
    successMessage: "Day removed",
    invalidate: [qk.bookings.days(tripId)],
    onSuccess: () => setDeleteOpen(false),
  })

  return (
    <div className="flex shrink-0 gap-1">
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={`Edit day ${day.dayNumber}`}
        onClick={() => setEditOpen(true)}
      >
        <PencilIcon className="size-4" />
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={`Delete day ${day.dayNumber}`}
        onClick={() => setDeleteOpen(true)}
      >
        <Trash2Icon className="size-4" />
      </Button>
      <TripDayDialog
        open={editOpen}
        onOpenChange={setEditOpen}
        bookingId={tripId}
        day={day}
        nextDayNumber={day.dayNumber}
      />
      <ConfirmDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title={`Remove day ${day.dayNumber}?`}
        description="This can't be undone."
        confirmLabel="Remove"
        variant="destructive"
        isPending={remove.isPending}
        onConfirm={() => remove.mutate({ id: day.id })}
      />
    </div>
  )
}

export function AddPassenger({ tripId }: { tripId: string }) {
  const [open, setOpen] = React.useState(false)
  return (
    <>
      <Button size="sm" onClick={() => setOpen(true)}>
        <PlusIcon data-icon="inline-start" />
        Add passenger
      </Button>
      <PaxDialog open={open} onOpenChange={setOpen} bookingId={tripId} />
    </>
  )
}

export function RemovePassenger({ id, name }: { id: string; name: string }) {
  const [open, setOpen] = React.useState(false)
  const remove = useActionMutation({
    action: removePax,
    successMessage: "Passenger removed",
    invalidate: [qk.bookings.all],
    onSuccess: () => setOpen(false),
  })

  return (
    <>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={`Remove ${name}`}
        onClick={() => setOpen(true)}
      >
        <XCircleIcon className="size-4" />
      </Button>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={`Remove ${name}?`}
        description="Their name and details are removed from this trip."
        confirmLabel="Remove"
        variant="destructive"
        isPending={remove.isPending}
        onConfirm={() => remove.mutate({ id })}
      />
    </>
  )
}
