/*
 * Confirmation dialog for destructive panel actions (Hide on Panel,
 * Force Quit App, Kill Alone Process).
 *
 * Cancel is added first, so it holds the initial key focus: an Enter or
 * Space pressed by reflex cancels instead of confirming. Escape cancels too.
 */

import Clutter from 'gi://Clutter'

import * as Dialog from 'resource:///org/gnome/shell/ui/dialog.js'
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js'

import { gettext as _ } from 'resource:///org/gnome/shell/extensions/extension.js'

/**
 * @param {object} params
 * @param {string} params.title
 * @param {string} [params.description]
 * @param {string} params.confirmLabel
 * @param {{title: string, description?: string}[]} [params.items] rows shown in a scrollable list
 * @param {Function} params.onConfirm runs after the dialog has closed
 * @param {object} [params.owner] signal emitter (menu, actor); its 'destroy' cancels the dialog
 * @returns {ModalDialog.ModalDialog|null} the open dialog, or null if it could not take the grab
 */
export function openConfirmDialog({
  title,
  description,
  confirmLabel,
  items,
  onConfirm,
  owner,
}) {
  const dialog = new ModalDialog.ModalDialog({ destroyOnClose: true })

  dialog.contentLayout.add_child(
    new Dialog.MessageDialogContent({ title, description: description ?? null }),
  )

  if (items?.length) {
    const section = new Dialog.ListSection()
    for (const item of items) {
      section.list.add_child(
        new Dialog.ListSectionItem({
          title: item.title,
          description: item.description ?? null,
        }),
      )
    }
    dialog.contentLayout.add_child(section)
  }

  // The thing being confirmed (app icon, menu) can go away while the dialog
  // is up; acting on it afterwards would hit a disposed object.
  let ownerDestroyId = 0
  if (owner) {
    ownerDestroyId = owner.connect('destroy', () => {
      ownerDestroyId = 0
      dialog.close()
    })
  }
  dialog.connect('destroy', () => {
    if (ownerDestroyId) owner.disconnect(ownerDestroyId)
    ownerDestroyId = 0
  })

  dialog.addButton({
    label: _('Cancel'),
    action: () => dialog.close(),
    key: Clutter.KEY_Escape,
  })
  dialog.addButton({
    label: confirmLabel,
    action: () => {
      dialog.close()
      try {
        onConfirm()
      } catch (e) {
        logError(e, 'DTP confirmDialog:onConfirm')
      }
    },
  })

  if (!dialog.open()) {
    dialog.destroy()
    return null
  }

  return dialog
}
