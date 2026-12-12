// 桌面 AOT 自带异步图像编码器；Node 服务只在超出内联预算时加载原生模块。
interface DesktopImage {
  resize(
    width: number,
    height: number,
    options: { fit: "inside"; withoutEnlargement: boolean },
  ): DesktopImage;
  webp(options: { lossless: boolean } | { quality: number }): DesktopImage;
  toBuffer(): Promise<Buffer>;
}
declare const Bun: {
  Image: new (data: Buffer, options: { maxPixels: number }) => DesktopImage;
};

const maxPixels = 32 * 1024 * 1024;

async function encode(data: Buffer, edge: number, lossless: boolean) {
  const options = lossless ? { lossless: true } : { quality: 88 };
  if (typeof Bun !== "undefined") {
    const image = new Bun.Image(data, { maxPixels });
    if (edge) image.resize(edge, edge, { fit: "inside", withoutEnlargement: true });
    return image.webp(options).toBuffer();
  }
  const { default: sharp } = await import("sharp");
  const image = sharp(data, { limitInputPixels: maxPixels }).autoOrient();
  if (edge) image.resize(edge, edge, { fit: "inside", withoutEnlargement: true });
  return image.webp(options).toBuffer();
}

/** 一次只解码一张。截图先尝试无损，预览不足以辨认细节时仍可按链接读取原图。 */
export async function imagePreview(data: Buffer, png: boolean, budget: number) {
  if (png) {
    const lossless = await encode(data, 0, true);
    if (lossless.length <= budget) return lossless;
  }
  for (const edge of [2048, 1280, 768, 384]) {
    const preview = await encode(data, edge, false);
    if (preview.length <= budget) return preview;
  }
  throw new Error("图片预览超过传输预算，请减少本次发送的图片数量");
}
