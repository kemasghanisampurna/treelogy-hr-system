import { avatarTone, cn, initials } from "@/lib/utils";

/** Address of a profile photo (private bucket, signed on demand by the API). */
export function avatarUrl(path?: string | null): string | null {
  return path ? `/api/files/avatars/${path}` : null;
}

/**
 * Round avatar: the person's photo when they have one, their initials otherwise.
 *
 * The initials stay underneath the photo, so a photo that fails to load (or is
 * still loading) shows the initials instead of a broken image; this also works
 * where the component is rendered without client JavaScript (the top bar).
 */
export function Avatar({
  name,
  photo,
  size = "md",
  className,
  me = false,
}: {
  name: string;
  /** Storage path in the `avatars` bucket. */
  photo?: string | null;
  size?: "sm" | "md" | "lg";
  className?: string;
  /** Marks the signed-in user's own avatar, so a new photo can be swapped in without a reload. */
  me?: boolean;
}) {
  const sizes = {
    sm: "h-8 w-8 text-xs",
    md: "h-10 w-10 text-sm",
    lg: "h-14 w-14 text-lg",
  };
  const src = avatarUrl(photo);
  return (
    <span
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full font-semibold text-cream ring-2 ring-white",
        avatarTone(name),
        sizes[size],
        className,
      )}
      data-me-avatar={me ? "" : undefined}
      aria-hidden
    >
      {initials(name)}
      {src && (
        <img
          src={src}
          alt=""
          loading="lazy"
          decoding="async"
          draggable={false}
          className="absolute inset-0 h-full w-full object-cover"
          onError={(e) => {
            e.currentTarget.style.display = "none";
          }}
        />
      )}
    </span>
  );
}

/**
 * Puts a new photo (or none) into every avatar of the signed-in user on the
 * page, including the server-rendered top bar and sidebar.
 *
 * @param path - New storage path, or `null` to fall back to the initials.
 */
export function swapMyAvatar(path: string | null): void {
  const src = avatarUrl(path);
  document.querySelectorAll<HTMLElement>("[data-me-avatar]").forEach((el) => {
    let img = el.querySelector("img");
    if (!src) {
      img?.remove();
      return;
    }
    if (!img) {
      img = document.createElement("img");
      img.alt = "";
      img.className = "absolute inset-0 h-full w-full object-cover";
      el.appendChild(img);
    }
    img.style.display = "";
    img.src = src;
  });
}
