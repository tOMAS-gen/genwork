import { NextResponse } from "next/server";
import { z } from "zod";
import { getGenstockItem } from "@/server/genstock";
import { withApi } from "@/server/api";
import { requireInternal } from "@/server/guards";

const idSchema = z.string().uuid("Producto inválido");

export const GET = withApi<{ params: Promise<{ id: string }> }>(async (_req, { params }) => {
  await requireInternal();
  const id = idSchema.parse((await params).id);
  const item = await getGenstockItem(id);
  return NextResponse.json(item);
});
