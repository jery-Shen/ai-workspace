import { X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

function Thumbnail({ file, onRemove }: { file: File; onRemove?: () => void }) {
  const [url, setUrl] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const preview = URL.createObjectURL(file);
    setUrl(preview);
    return () => URL.revokeObjectURL(preview);
  }, [file]);

  return <div className="chat-thumbnail">
    <button type="button" className="chat-image-open" aria-label={`查看图片 ${file.name}`} onClick={() => dialog.current?.showModal()}>
      {url && <img src={url} alt={file.name} />}
    </button>
    {onRemove && <button type="button" className="chat-image-remove" aria-label={`移除图片 ${file.name}`} title="移除图片" onClick={onRemove}><X size={13} /></button>}
    <dialog className="chat-image-dialog" ref={dialog} aria-label="图片预览" onClick={() => dialog.current?.close()}>
      {url && <img src={url} alt={file.name} />}
      <button type="button" aria-label="关闭预览"><X size={18} /></button>
    </dialog>
  </div>;
}

export default function ChatImages({ files, onRemove }: { files: File[]; onRemove?: (index: number) => void }) {
  return <div className="chat-images" role="group" aria-label={onRemove ? '待发送图片' : '消息图片'}>
    {files.map((file, index) => <Thumbnail key={index} file={file} onRemove={onRemove && (() => onRemove(index))} />)}
  </div>;
}
