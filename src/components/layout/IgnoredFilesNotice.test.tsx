import { act, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../lib/api");

import * as api from "../../lib/api";
import { IgnoredFilesNotice } from "./IgnoredFilesNotice";

const copy = {
  file: "my-household copy.yaml",
  used: "my-household.yaml",
  household_id: "my-household",
  newer: false,
};

describe("IgnoredFilesNotice", () => {
  beforeEach(() => {
    vi.mocked(api.listIgnoredFiles).mockReset().mockResolvedValue([]);
  });

  it("says nothing when every file is in use", async () => {
    render(<IgnoredFilesNotice />);
    await act(async () => {});
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("names the ignored file and the one used instead", async () => {
    vi.mocked(api.listIgnoredFiles).mockResolvedValue([copy]);

    render(<IgnoredFilesNotice />);

    expect(await screen.findByRole("status")).toHaveTextContent(
      "Not using “my-household copy.yaml” in the plans folder: it holds the same household as “my-household.yaml”",
    );
  });

  it("says when the ignored file is the newer one, and how to use it", async () => {
    vi.mocked(api.listIgnoredFiles).mockResolvedValue([{ ...copy, newer: true }]);

    render(<IgnoredFilesNotice />);

    const notice = await screen.findByRole("status");
    expect(notice).toHaveTextContent("changed more recently");
    expect(notice).toHaveTextContent(
      "quit the app, move “my-household.yaml” out of the plans folder",
    );
    // Following this blindly would set the newer balances aside.
    expect(notice).not.toHaveTextContent("move the extra file out");
  });

  it("looks again when the window is returned to", async () => {
    render(<IgnoredFilesNotice />);
    await act(async () => {});

    vi.mocked(api.listIgnoredFiles).mockResolvedValue([copy]);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });

    expect(screen.getByRole("status")).toHaveTextContent("my-household copy.yaml");
  });
});
