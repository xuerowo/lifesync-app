import { useState, useEffect, useRef } from 'react';

interface EditableContentProps {
  initialValue: string;
  /** 離開欄位、而且內容有改時呼叫 */
  onSave: (value: string) => void;
  className?: string;
  placeholder?: string;
}

const EditableContent = ({ initialValue, onSave, className, placeholder }: EditableContentProps) => {
  const [localValue, setLocalValue] = useState(initialValue);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    setLocalValue(initialValue);
  }, [initialValue]);

  useEffect(() => {
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
      textareaRef.current.style.height = textareaRef.current.scrollHeight + 'px';
    }
  }, [localValue]);

  return (
    <textarea
      ref={textareaRef}
      value={localValue}
      placeholder={placeholder}
      rows={1}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => setLocalValue(e.target.value)}
      onBlur={() => {
        if (localValue !== initialValue) {
          onSave(localValue);
        }
      }}
      className={className}
    />
  );
};

export default EditableContent;
