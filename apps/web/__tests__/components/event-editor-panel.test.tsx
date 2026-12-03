/** @jest-environment jsdom */

import React, { act } from "react";
import { afterEach, beforeEach, expect, it, jest } from "@jest/globals";
import { createRoot, type Root } from "react-dom/client";

import { EventEditorPanel } from "../../components/event-editor/event-editor-panel";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const onClose = jest.fn();
const onLeaveThen = jest.fn();

function render(props: { confirmsDiscard?: boolean; keyboardActive?: boolean; contentKey?: string } = {}) {
  act(() =>
    root.render(
      <>
        <button type="button" id="chip">Event</button>
        <a href="#mail" id="mail">Mail</a>
        <EventEditorPanel
          ariaLabel="Design review"
          confirmsDiscard={props.confirmsDiscard ?? false}
          contentKey={props.contentKey ?? "event-1"}
          keyboardActive={props.keyboardActive ?? true}
          onClose={onClose}
          onLeaveThen={onLeaveThen}
        >
          <p>Details</p>
        </EventEditorPanel>
      </>,
    ),
  );
}

const escape = () =>
  act(() => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });

beforeEach(() => {
  jest.clearAllMocks();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

it("takes focus when an event opens", () => {
  render();
  expect(document.activeElement).toBe(container.querySelector('[data-slot="event-panel"]'));
});

it("closes on Escape, but not while a menu or another surface has the keyboard", () => {
  render();
  const menu = document.createElement("div");
  menu.setAttribute("data-radix-popper-content-wrapper", "");
  document.body.appendChild(menu);
  escape();
  expect(onClose).not.toHaveBeenCalled();
  menu.remove();
  render({ keyboardActive: false });
  escape();
  expect(onClose).not.toHaveBeenCalled();
  render();
  escape();
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("asks before a link leaves unsaved changes, then follows it", () => {
  const clicked = jest.fn((event: Event) => event.preventDefault());
  render({ confirmsDiscard: true });
  const link = container.querySelector<HTMLAnchorElement>("#mail");
  link?.addEventListener("click", clicked);
  act(() => link?.click());
  expect(clicked).not.toHaveBeenCalled();
  expect(onLeaveThen).toHaveBeenCalledTimes(1);

  const leave = onLeaveThen.mock.calls[0]?.[0] as () => void;
  act(() => leave());
  expect(clicked).toHaveBeenCalledTimes(1);
});

it("lets links through when nothing is unsaved", () => {
  const clicked = jest.fn((event: Event) => event.preventDefault());
  render();
  const link = container.querySelector<HTMLAnchorElement>("#mail");
  link?.addEventListener("click", clicked);
  act(() => link?.click());
  expect(clicked).toHaveBeenCalledTimes(1);
  expect(onLeaveThen).not.toHaveBeenCalled();
});
