/**
 * Foto profil: the profile header's avatar, with a camera button to set or
 * change one's own photo.
 *
 * The picked image is cropped to a centred square and scaled to 512 px in the
 * browser (a phone photo of several MB becomes a JPEG of ~60 KB), uploaded to
 * the private `avatars` bucket through `/api/files`, then attached with
 * `profile.set_avatar` (migration 0112).
 */
import { useRef, useState } from "react";
import { Camera, Loader2, Trash2 } from "lucide-react";
import { Avatar, swapMyAvatar } from "@/components/ui/avatar";
import { useToast } from "@/components/ui/toast";
import { uploadFile, writeOp } from "@/lib/client";
import { apiErrorMessage } from "@/lib/api-error";
import type { Locale } from "@/lib/i18n";

const SIDE = 512;

const STR = {
  id: {
    change: "Ganti foto",
    add: "Tambah foto",
    remove: "Hapus foto",
    saved: "Foto profil tersimpan.",
    removed: "Foto profil dihapus.",
    notImage: "Pilih file gambar (JPG, PNG, atau WebP).",
    unreadable: "Gambar ini tidak bisa dibaca. Coba foto lain, atau ambil ulang dengan kamera.",
  },
  en: {
    change: "Change photo",
    add: "Add photo",
    remove: "Remove photo",
    saved: "Profile photo saved.",
    removed: "Profile photo removed.",
    notImage: "Choose an image file (JPG, PNG or WebP).",
    unreadable: "This image can't be read. Try another one, or take a new photo.",
  },
} as const;

/**
 * Crops an image file to a centred square and encodes it as a JPEG.
 *
 * @param file - The picked image.
 * @returns The JPEG, at most {@link SIDE} pixels a side.
 */
async function squareJpeg(file: File): Promise<Blob> {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.decoding = "async";
    img.src = url;
    await img.decode();
    const crop = Math.min(img.naturalWidth, img.naturalHeight);
    const side = Math.min(SIDE, crop);
    const canvas = document.createElement("canvas");
    canvas.width = side;
    canvas.height = side;
    const ctx = canvas.getContext("2d");
    if (!ctx || crop === 0) throw new Error("canvas");
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(
      img,
      (img.naturalWidth - crop) / 2,
      (img.naturalHeight - crop) / 2,
      crop,
      crop,
      0,
      0,
      side,
      side,
    );
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.86));
    if (!blob) throw new Error("encode");
    return blob;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function AvatarUpload({
  employeeId,
  name,
  initialPath,
  locale = "id",
}: {
  employeeId: string;
  name: string;
  initialPath: string | null;
  locale?: Locale;
}) {
  const t = STR[locale];
  const toast = useToast();
  const input = useRef<HTMLInputElement>(null);
  const [path, setPath] = useState<string | null>(initialPath);
  const [busy, setBusy] = useState(false);

  async function save(next: string | null): Promise<boolean> {
    const res = await writeOp<{ ok: boolean; avatarPath: string | null }>("profile.set_avatar", { path: next });
    if (!res.ok) {
      toast.error(apiErrorMessage(res.data.error, locale, res.status));
      return false;
    }
    setPath(next);
    swapMyAvatar(next);
    return true;
  }

  async function onPick(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (file.type && !file.type.startsWith("image/")) {
      toast.error(t.notImage);
      return;
    }
    setBusy(true);
    try {
      let jpeg: Blob;
      try {
        jpeg = await squareJpeg(file);
      } catch {
        toast.error(t.unreadable);
        return;
      }
      const up = await uploadFile("avatars", jpeg, "image/jpeg", employeeId);
      if (!up.ok || !up.data.path) {
        toast.error(apiErrorMessage(up.data.error, locale, up.status));
        return;
      }
      if (await save(up.data.path)) toast.success(t.saved);
    } finally {
      setBusy(false);
    }
  }

  async function onRemove() {
    setBusy(true);
    try {
      if (await save(null)) toast.success(t.removed);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex shrink-0 flex-col items-center gap-1.5">
      <button
        type="button"
        onClick={() => input.current?.click()}
        disabled={busy}
        className="group relative cursor-pointer rounded-full outline-none focus-visible:ring-2 focus-visible:ring-lime disabled:cursor-wait"
        aria-label={path ? t.change : t.add}
        title={path ? t.change : t.add}
      >
        <Avatar
          name={name}
          photo={path}
          size="lg"
          className="h-20 w-20 text-2xl ring-4 ring-forest-700"
        />
        <span className="absolute inset-0 flex items-center justify-center rounded-full bg-bark/0 text-transparent transition-colors group-hover:bg-bark/45 group-hover:text-cream">
          {busy ? <Loader2 className="h-6 w-6 animate-spin text-cream" /> : <Camera className="h-6 w-6" />}
        </span>
        <span className="absolute -bottom-0.5 -right-0.5 flex h-8 w-8 items-center justify-center rounded-full bg-lime text-bark shadow ring-2 ring-bark">
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Camera className="h-4 w-4" />}
        </span>
      </button>
      {path && (
        <button
          type="button"
          onClick={onRemove}
          disabled={busy}
          className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-forest-100/70 transition-colors hover:text-cream disabled:opacity-50"
        >
          <Trash2 className="h-3 w-3" /> {t.remove}
        </button>
      )}
      <input
        ref={input}
        type="file"
        accept="image/jpeg,image/png,image/webp,image/heic,image/heif,image/*"
        className="hidden"
        onChange={onPick}
      />
    </div>
  );
}
