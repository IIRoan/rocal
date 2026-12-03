import { Bell, Loader2 } from "lucide-react";
import type { EventReminderMailView } from "@workspace/calendar-core";
import { getEventColorStyles } from "@workspace/ui/components/calendar";
import { Button } from "@workspace/ui/components/ui/button";
import { MAIL_PAGE_BUTTON_CLASS, MailPageDateTile, MailPageSection } from "./mail-page";

type EventReminderSectionProps = {
  eventId: string;
  loading: boolean;
  deleted: boolean;
  error: string | null;
  reminder: EventReminderMailView | null;
};

function describeReminder({ loading, deleted, error, reminder }: EventReminderSectionProps) {
  if (loading) {
    return {
      title: "Loading event details…",
      details: (
        <p className="flex items-center gap-2">
          <Loader2 aria-hidden className="size-3.5 animate-spin" />
          Fetching the latest event content from your calendar.
        </p>
      ),
    };
  }
  if (deleted) {
    return { title: "Event deleted", details: <p>This event is no longer in your calendar.</p> };
  }
  if (error) {
    return { title: "Couldn't load event", details: <p className="text-destructive">{error}</p> };
  }
  if (!reminder) return { title: "Event reminder", details: null };
  return {
    title: reminder.title,
    details: (
      <>
        <p className="tabular-nums">{`${reminder.eventDate} · ${reminder.eventTime}`}</p>
        {reminder.location ? <p>{reminder.location}</p> : null}
      </>
    ),
  };
}

/** The event a reminder mail is about, while its details load or when they are gone. */
export function EventReminderSection(props: EventReminderSectionProps) {
  const { eventId, loading, deleted } = props;
  const { title, details } = describeReminder(props);

  return (
    <MailPageSection
      label="Event reminder"
      leading={
        <MailPageDateTile icon={<Bell className="size-5" />} style={getEventColorStyles(undefined)} faded={deleted} />
      }
      title={title}
      details={details}
      action={
        // Calendar is the way forward when the details fail to load, so the link stays on error.
        loading || deleted ? null : (
          <Button asChild variant="secondary" className={MAIL_PAGE_BUTTON_CLASS}>
            <a href={`/calendar?eventId=${encodeURIComponent(eventId)}`}>Open event</a>
          </Button>
        )
      }
    />
  );
}
