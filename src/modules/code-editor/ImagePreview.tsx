import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { TransformComponent, TransformWrapper } from 'react-zoom-pan-pinch';

type ImagePreviewProps = { src: string; name: string };

/** Used by CodeEditor for image files; the existing zoom library owns wheel, drag and touch interactions. */
export default function ImagePreview({ src, name }: ImagePreviewProps) {
  const { t } = useTranslation('codeEditor');
  const image = useRef<HTMLImageElement>(null);
  // Tracks which src failed to decode so switching images clears any prior error automatically.
  const [failedSrc, setFailedSrc] = useState<string | null>(null);

  if (!src || failedSrc === src) {
    return (
      <div role="alert" className="grid h-full place-items-center p-4 text-center text-sm text-muted-foreground">
        {t('filePreview.error', 'Unable to display this file.')}
      </div>
    );
  }

  return (
    <TransformWrapper
      minScale={0.1}
      maxScale={8}
      centerOnInit
      centerZoomedOut
      limitToBounds={false}
      doubleClick={{ mode: 'reset' }}
    >
      {({ zoomIn, zoomOut, resetTransform, centerView }) => (
        <div className="relative h-full overflow-hidden">
          <TransformComponent
            wrapperStyle={{ width: '100%', height: '100%' }}
            contentStyle={{ width: '100%', height: '100%' }}
          >
            <img
              ref={image}
              src={src}
              alt={name}
              onError={() => setFailedSrc(src)}
              className="m-auto max-h-full max-w-full object-contain"
              draggable={false}
            />
          </TransformComponent>
          <div className="absolute bottom-3 left-1/2 flex -translate-x-1/2 gap-3 rounded border border-border bg-background/90 px-3 py-1 text-sm">
            <button
              type="button"
              title={t('filePreview.zoomIn')}
              aria-label={t('filePreview.zoomIn')}
              onClick={() => void zoomIn()}
            >
              ＋
            </button>
            <button
              type="button"
              title={t('filePreview.zoomOut')}
              aria-label={t('filePreview.zoomOut')}
              onClick={() => void zoomOut()}
            >
              −
            </button>
            <button
              type="button"
              onClick={() => {
                const element = image.current;
                if (element?.clientWidth && element.naturalWidth > 0) {
                  void centerView(Math.min(8, Math.max(0.1, element.naturalWidth / element.clientWidth)));
                }
              }}
            >
              {t('filePreview.originalSize')}
            </button>
            <button type="button" onClick={() => void resetTransform()}>
              {t('filePreview.fitImage')}
            </button>
          </div>
        </div>
      )}
    </TransformWrapper>
  );
}
