import { ArrowLeft } from "lucide-react";
import { shouldShowInvitationActions } from "@workspace/calendar-core";
import {
  Drawer,
  DrawerContent,
  DrawerShell,
  DrawerTitle,
} from "@workspace/ui/components/ui/drawer";

import { EventEditorBody } from "./event-editor-body";
import { EventEditorFooter } from "./event-editor-footer";
import { EventEditorFormHeader } from "./event-editor-header";
import { EventEditorPanel } from "./event-editor-panel";
import { EventEditorPopover } from "./event-editor-popover";
import { EventEditorReadHeader } from "./event-editor-read-header";
import { EventInvitationAnswer } from "./event-invitation-answer";
import type { EventEditorViewProps } from "./types";
import { useSaveShortcut } from "./use-save-shortcut";

export function EventEditorView({
  anchorPosition,
  badgeItem,
  calendars,
  categories,
  confirmsDiscard,
  dialogTitle,
  eventForm,
  flags,
  handleEventDelete,
  handleEventDownloadIcs,
  handleEventSave,
  handleInvitationResponse,
  invitationResponsePending,
  invitationStatus,
  keyboardActive,
  layout,
  localSettings,
  onBack,
  onCancelEdit,
  onLeaveThen,
  onOpenChange,
  open,
  recurringModal,
}: EventEditorViewProps) {
  const close = () => onOpenChange(false);
  const desktop = layout !== "mobile";
  const storedEvent = eventForm.selectedEvent?.id ? eventForm.selectedEvent : null;
  useSaveShortcut(open && keyboardActive && !flags.isViewMode, handleEventSave);

  const header = flags.isViewMode ? (
    <EventEditorReadHeader
      badgeItem={badgeItem}
      calendar={calendars.find((calendar) => calendar.id === eventForm.eventCalendarId)}
      canEditEvent={flags.canEdit}
      eventForm={eventForm}
      onClose={close}
      onDelete={handleEventDelete}
      onDownloadIcs={handleEventDownloadIcs}
    />
  ) : (
    <EventEditorFormHeader
      badgeItem={badgeItem}
      desktop={desktop}
      dialogTitle={dialogTitle}
      leadingSlot={
        layout === "embedded" ? (
          <button
            type="button"
            onClick={onBack}
            aria-label="Back"
            className="-ml-1 flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors cursor-pointer outline-none hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ArrowLeft className="size-4" />
          </button>
        ) : null
      }
      onClose={layout === "embedded" ? undefined : close}
    />
  );
  const body = (
    <EventEditorBody
      key={storedEvent?.id ?? "new"}
      answer={
        shouldShowInvitationActions(storedEvent) ? (
          <EventInvitationAnswer
            className="mt-[22px]"
            pending={invitationResponsePending}
            status={invitationStatus}
            onRespond={handleInvitationResponse}
          />
        ) : null
      }
      eventForm={eventForm}
      isViewMode={flags.isViewMode}
      localSettings={localSettings}
      calendars={calendars}
      categories={categories}
      onSubmit={handleEventSave}
      desktop={desktop}
    />
  );
  const footer = flags.isViewMode ? null : (
    <EventEditorFooter
      canEditEvent={flags.canEdit}
      desktop={desktop}
      eventForm={eventForm}
      handleEventSave={handleEventSave}
      onCancel={storedEvent ? onCancelEdit : layout === "embedded" ? onBack : close}
    />
  );

  if (layout === "mobile") {
    return (
      <>
        <Drawer
          open={open}
          onOpenChange={onOpenChange}
          // The form clears only after the slide, so the sheet does not empty while it leaves.
          onAnimationEnd={(isOpen) => {
            if (!isOpen) eventForm.resetForm();
          }}
          direction="bottom"
          modal={true}
          // Swipes and outside taps cannot ask first, so unsaved changes close only through the buttons, which do.
          dismissible={!confirmsDiscard}
        >
          <DrawerContent
            responsive
            responsiveHeight="92dvh"
            aria-describedby={undefined}
            // repo-rules-allow motion-compositor-only: vaul's responsive drawer snaps between real sheet heights, which transform cannot express.
            className="rounded-t-[30px] bg-card border-none flex flex-col gap-0 overflow-hidden pb-0 transition-[max-height,bottom] duration-200 ease-out"
          >
            <DrawerTitle className="sr-only">{dialogTitle}</DrawerTitle>
            <DrawerShell
              data-testid="mobile-event-editor-shell"
              header={header}
              footer={footer}
              bodyClassName="min-h-0"
            >
              <div
                data-testid="mobile-event-editor-main"
                className="flex min-h-0 flex-col overflow-hidden"
              >
                {body}
              </div>
            </DrawerShell>
          </DrawerContent>
        </Drawer>
        {recurringModal}
      </>
    );
  }

  const desktopContent = (
    <>
      {header}
      {body}
      {footer}
    </>
  );

  if (layout === "popover" && anchorPosition) {
    return (
      <EventEditorPopover
        open={open}
        onOpenChange={onOpenChange}
        anchorPosition={anchorPosition}
        ariaLabel={dialogTitle}
        recurringModal={recurringModal}
      >
        {desktopContent}
      </EventEditorPopover>
    );
  }

  if (layout === "embedded") {
    return (
      <>
        {desktopContent}
        {recurringModal}
      </>
    );
  }

  return open ? (
    <>
      <EventEditorPanel
        ariaLabel={dialogTitle}
        confirmsDiscard={confirmsDiscard}
        contentKey={storedEvent?.id ?? "new"}
        keyboardActive={keyboardActive}
        onClose={close}
        onLeaveThen={onLeaveThen}
      >
        {desktopContent}
      </EventEditorPanel>
      {recurringModal}
    </>
  ) : null;
}
