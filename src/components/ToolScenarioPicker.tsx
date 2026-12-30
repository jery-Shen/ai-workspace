import {
  Blocks,
  Check,
  Laptop,
  Sparkles,
  Wrench,
} from 'lucide-react';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { ToolScenario } from '../types';

interface ToolScenarioPickerProps {
  value: string;
  scenarios: ToolScenario[];
  loading: boolean;
  disabled: boolean;
  onChange: (value: string) => void;
}

const scenarioDetails = {
  'runner-control': { label: '本机编码', icon: Laptop, description: '查询本机编码任务，并在确认后派发新任务。' },
} as const;

type KnownScenarioId = keyof typeof scenarioDetails;

const baseOptions = [
  { id: 'auto', label: '自动（按需使用）', description: '工具较少时直接加载，较多时按需发现。', icon: Sparkles },
  { id: 'none', label: '不使用工具', description: '以纯聊天方式回答，不调用业务工具。', icon: Wrench },
] as const;

function isKnownScenario(id: string): id is KnownScenarioId {
  return Object.hasOwn(scenarioDetails, id);
}

export default function ToolScenarioPicker({ value, scenarios, loading, disabled, onChange }: ToolScenarioPickerProps) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [focusMenuItem, setFocusMenuItem] = useState(false);
  const pickerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const scenarioOptions = scenarios
    .filter((scenario): scenario is ToolScenario & { id: KnownScenarioId } => isKnownScenario(scenario.id))
    .map((scenario) => ({
      id: scenario.id,
      label: scenarioDetails[scenario.id].label,
      description: scenario.description || scenarioDetails[scenario.id].description,
      icon: scenarioDetails[scenario.id].icon,
      missingCapabilities: scenario.missingCapabilities ?? [],
    }));
  const options = [...baseOptions, ...scenarioOptions];
  const selectedOption = options.find((option) => option.id === value);
  const selectedIndex = Math.max(options.findIndex((option) => option.id === value), 0);
  // A saved conversation may use a scenario no longer offered in the menu.
  const triggerLabel = value === 'auto' ? null
    : selectedOption?.label ?? scenarios.find(scenario => scenario.id === value)?.name ?? `${value}（不可用）`;

  useEffect(() => {
    if (disabled) {
      setOpen(false);
      setFocusMenuItem(false);
    }
  }, [disabled]);

  useEffect(() => {
    if (!open) return;

    function closeOnOutsidePointer(event: MouseEvent) {
      if (!pickerRef.current?.contains(event.target as Node)) {
        setOpen(false);
        setFocusMenuItem(false);
      }
    }

    document.addEventListener('mousedown', closeOnOutsidePointer);
    return () => document.removeEventListener('mousedown', closeOnOutsidePointer);
  }, [open]);

  useEffect(() => {
    if (!open || !focusMenuItem) return;
    menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')[activeIndex]?.focus();
    setFocusMenuItem(false);
  }, [activeIndex, focusMenuItem, open]);

  function closeAndRestoreFocus() {
    setOpen(false);
    setFocusMenuItem(false);
    triggerRef.current?.focus();
  }

  function openMenu(shouldFocusItem = false, index = selectedIndex) {
    if (disabled) return;
    setActiveIndex(index);
    setFocusMenuItem(shouldFocusItem);
    setOpen(true);
  }

  function selectOption(nextValue: string) {
    setOpen(false);
    setFocusMenuItem(false);
    triggerRef.current?.focus();
    if (nextValue !== value) onChange(nextValue);
  }

  function handleTriggerKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      openMenu(true, selectedIndex);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      openMenu(true, options.length - 1);
    } else if (event.key === 'Escape' && open) {
      event.preventDefault();
      closeAndRestoreFocus();
    }
  }

  function handleMenuKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeAndRestoreFocus();
    } else if (event.key === 'Tab') {
      setOpen(false);
      setFocusMenuItem(false);
    }
  }

  function handleOptionKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let nextIndex: number | null = null;
    if (event.key === 'ArrowDown') nextIndex = (index + 1) % options.length;
    if (event.key === 'ArrowUp') nextIndex = (index - 1 + options.length) % options.length;
    if (event.key === 'Home') nextIndex = 0;
    if (event.key === 'End') nextIndex = options.length - 1;

    if (nextIndex !== null) {
      event.preventDefault();
      setActiveIndex(nextIndex);
      setFocusMenuItem(true);
      return;
    }

    if (event.key === 'Escape') {
      event.preventDefault();
      closeAndRestoreFocus();
    }
  }

  return (
    <div className="scenario-picker" ref={pickerRef}>
      <button
        ref={triggerRef}
        type="button"
        className="scenario-trigger"
        aria-label="工具场景"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls="tool-scenario-menu"
        aria-describedby="tool-scenario-hint"
        title="选择业务场景"
        disabled={disabled}
        onClick={() => (open ? setOpen(false) : openMenu())}
        onKeyDown={handleTriggerKeyDown}
      >
        <Blocks size={16} aria-hidden="true" />
        {triggerLabel && <span className="scenario-trigger-label">{triggerLabel}</span>}
      </button>

      {open && (
        <div className="scenario-popover" id="tool-scenario-menu" role="menu" aria-label="业务场景" ref={menuRef} onKeyDown={handleMenuKeyDown}>
          <p className="scenario-header">业务场景</p>
          <div className="scenario-menu">
            {options.map((option, index) => {
              const Icon = option.icon;
              const isSelected = option.id === value;
              return (
                <button
                  key={option.id}
                  type="button"
                  className={`scenario-option${isSelected ? ' scenario-option-selected' : ''}`}
                  role="menuitemradio"
                  aria-checked={isSelected}
                  tabIndex={index === activeIndex ? 0 : -1}
                  onClick={() => selectOption(option.id)}
                  onKeyDown={(event) => handleOptionKeyDown(event, index)}
                >
                  <span className="scenario-option-icon" aria-hidden="true"><Icon size={16} /></span>
                  <span className="scenario-option-copy">
                    <span className="scenario-option-name">{option.label}</span>
                    <span className="scenario-option-description">{option.description}</span>
                    {'missingCapabilities' in option && option.missingCapabilities.length > 0 && (
                      <span className="scenario-option-missing">缺少能力：{option.missingCapabilities.join('、')}</span>
                    )}
                  </span>
                  {isSelected && <Check className="scenario-option-check" size={16} aria-label="已选择" />}
                </button>
              );
            })}
          </div>
          {loading && <p className="scenario-loading" role="status">正在更新业务场景…</p>}
        </div>
      )}
    </div>
  );
}
