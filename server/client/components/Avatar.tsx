import { useState } from "react";
import { avatarHue, initials } from "../lib/avatar";

/** What an avatar needs to know about its account; the account, a review's author and a user list all have it. */
export interface AvatarSubject {
  id: number;
  username: string;
  display_name: string | null;
  avatar: { large: string; small: string } | null;
}

/**
 * An account's picture, round, or its initials on its own colour when it has none (or the picture won't load). The
 * small file is used up to 64 pixels across, the large one above that.
 */
export function Avatar({ user, size = 32, className = "" }: { user: AvatarSubject; size?: number; className?: string }) {
  // Remembered per address, so a new picture is tried again rather than staying on the initials
  const [failed, setFailed] = useState<string | null>(null);
  const name = user.display_name ?? user.username;
  const src = user.avatar ? (size <= 64 ? user.avatar.small : user.avatar.large) : null;
  const box = { width: size, height: size };

  if (src && failed !== src) {
    return (
      <img
        src={src}
        alt=""
        width={size}
        height={size}
        style={box}
        onError={() => setFailed(src)}
        className={`shrink-0 rounded-full bg-gray-800 object-cover ${className}`}
      />
    );
  }
  return (
    <span
      aria-hidden
      style={{ ...box, backgroundColor: `hsl(${avatarHue(user.id)} 45% 38%)`, fontSize: Math.max(9, Math.round(size * 0.4)) }}
      className={`inline-flex shrink-0 select-none items-center justify-center rounded-full font-semibold leading-none text-white ${className}`}
    >
      {initials(name)}
    </span>
  );
}
